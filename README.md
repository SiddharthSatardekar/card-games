# Card Table

Play cards online with friends, with voice and video chat.

## How the game works

1. The host deals cards. Players take turns in seat order; the round winner starts the next round.
2. On your turn you play **one card** to the table. Your turn ends when you play.
3. The first card of the round is the **opening card** (highlighted). Its suit must be followed.
4. If you hold that suit you must play it. If you don't, you may draw from the deck as many times as you like, then play any card.
5. When everyone has played, the **highest card of the opening suit** wins the round (A, K, Q, J, 10 … 2). Cards of other suits can't win, even an Ace.
6. The winner's win count goes up on their profile picture and the next round starts automatically.

## What it does

- **Sitting down:** Start a table and share the invite link. Friends type a name once and sit down; the link's preview in a chat says whose table it is and how many are there.
- **Permanent tables:** "Create a permanent table" gives a table with a name and a link that works for ever. Share it once; anyone who has it opens it and sits straight down, and the home page lists your tables for one-tap joining. The owner is host whenever they sit down (ownership is a key kept in the owner's browser) and can rename the table. There is no database: after a restart the first person to open the link brings the table back, with the last settings their browser saw. Scores of a running game don't survive a restart.
- **The table:** A real card table with everyone seated round it. Each played card lies in front of the person who played it, a green edge marks the one currently winning, and a ring round a picture shows whose turn it is.
- **Playing a card:** Tap (or click) once to select and again to play, or swipe it up to the table. Drag it onto a friend to give it to them (not in Bol Bachan). Your hand sorts itself, and cards you can't play now are dimmed.
- **Winning a round:** The winning card glows, the cards sweep to the winner and the next round starts by itself. Finished rounds are listed under the table; tap one to see its cards.
- **Game types** (the host picks one before dealing, and **Singles** or **Teams** for any of them; in teams every other seat plays together):
  - **Default:** follow the opening suit (draw if you can't); highest card of the opening suit wins. Most rounds wins.
  - **Mendi Coat:** every card is dealt. The first card played off-suit sets **Hukum** (trump) for the rest of the game. Whoever captures the most 10s wins.
  - **Rang:** one player sees 5 cards and picks Hukum, then the rest are dealt. The first to win more than half of the rounds wins.
  - **Bol Bachan** (say your number, keep your word)**:** deals of 5, 6, 7, 6, 5… cards, one round per card. In turn everyone says how many rounds they'll win; the numbers may not add up to the number of cards, so the last player can't say the one that would. The host says first, then the next player in each new deal. The highest number picks Hukum. Exactly your number scores 10 a round (5 for a correct 0); otherwise you lose 2 for each round you're away from it, except that after saying 0 you get 1 for each round won. Points add up until the host finishes the game.

  New games are added in `GAMES` at the top of `server.js`.
- **The evening's score:** A game ends by itself when the cards run out. Games won add up until the host ends the evening, which crowns a winner and makes a picture to share.
- **Menus:** Tap a player's picture to give them a card (not in Bol Bachan). The host also finds Make host, Skip this turn, Sit out and Remove there. Tap your own picture to send a reaction. Everything else is behind the ⋯ button: sounds, rules, what happened so far, microphone, your name, and for the host the table's look (green felt, blue felt or wood) and End game.
- **Computer players:** The host can add 1, 2 or 3 before dealing. They play every game by themselves, seeing only their own cards.
- **Turn timer:** Off by default. Before dealing, the host can choose 30, 60, 90 or 120 seconds for each turn. When time runs out, that player's lowest allowed card is played for them.
- **Slow or missing players:** The host can skip whoever's turn it is with the Skip button on the table. If the host leaves, or is gone for 30 seconds, the next player becomes host.
- **Voice and video (optional):** Your picture turns into your video. A popup explains how to unblock the camera or mic if the browser blocked it.
- **Refresh-safe:** If you reload the page or your connection drops, you rejoin with the same cards. Anyone who arrives mid-game is dealt in on the next one.

## Run on your computer

Requires Node.js 18 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000. To try it alone, open a second browser tab and join with the room code.

## Put it online (free): Render

1. Push this folder to a GitHub repository.
2. Go to https://render.com and create a **New → Web Service** from that repository.
3. Use these settings:
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: Free
4. Deploy. You get a link like `https://card-table-xyz.onrender.com`. Share it with friends.

The site is served over HTTPS, which browsers require before they allow mic and camera access.

Notes:
- Render's free tier sleeps after about 15 minutes with no visitors. The first visit after that takes about 30 seconds to wake it up.
- Game rooms are kept in memory, so a redeploy or restart ends running games. Permanent tables come back when someone opens their link.
- Any host that runs Node.js and supports WebSockets also works (Railway, Fly.io, a VPS).

## If some players can't hear or see each other

Voice and video connect players directly (peer to peer). On most home Wi-Fi and mobile networks this works with the built-in STUN servers. Some strict networks, such as offices and some mobile carriers, need a TURN relay. You can get free TURN credentials from a provider such as Metered (metered.ca) and set these environment variables on the host:

```
TURN_URL=turn:your.turn.server:3478,turns:your.turn.server:443
TURN_USER=...
TURN_PASS=...
```

Voice and video run as a mesh, where every player connects to every other player. This works well for up to about 6–8 people with cameras on. With only mics on, you can have more.

## Voice/video across different networks (TURN relay)

Players on the same Wi-Fi connect directly. Players on different networks
(other countries, mobile data, strict routers) need a relay. On Render, add
environment variables for one of:

- **Cloudflare (recommended, free up to 1,000 GB a month):** in the Cloudflare
  dashboard go to Realtime → TURN Server, create a TURN key, then set
  `CLOUDFLARE_TURN_KEY_ID` (the key's ID) and `CLOUDFLARE_TURN_API_TOKEN` (its
  API token). When these are set, Metered is not used.
- **Metered.ca (free plan is only 500 MB a month):** `METERED_API_KEY` (from the Metered dashboard), plus
  `METERED_APP` if your Metered app name isn't `cardgames`.
- **Any TURN service:** `TURN_URL` (comma-separated `turn:`/`turns:` URLs),
  `TURN_USER`, `TURN_PASS`.

Check it at `/config`: `"relay": true` means the relay is set up.
