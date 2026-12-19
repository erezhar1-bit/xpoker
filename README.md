# X Poker — live server

Private Texas Hold'em for up to 9 friends, with live video and voice, personal invite links, rebuys and a shared Settle up.
Money is only tracked for settling up. The server never holds or moves money.

## Settings (Render → your service → Environment)

| Key | What to put |
| --- | --- |
| `PLAYERS` | Up to 9 players in seat order: `Erez:erez@mail.com, Moti:moti@mail.com, Dani:dani@mail.com` |
| `SECRET` | Any long random text. Changing it changes everyone's invite link. |
| `ADMIN_KEY` | A password for the invite-links page. |
| `LIVEKIT_URL` | From LiveKit Cloud, starts with `wss://` |
| `LIVEKIT_API_KEY` | From LiveKit Cloud → Settings → API keys |
| `LIVEKIT_API_SECRET` | From the same place |

## Render

- New → Web Service → pick this GitHub repo
- Build command: `npm install`
- Start command: `node server.js`
- Instance type: Free

## Invite links

Open `https://YOUR-APP.onrender.com/admin?key=YOUR_ADMIN_KEY` and send each player only their own link.

## Notes

- Blinds $0.50 / $1, first buy-in at least $50, rebuys $1 to $1,000, 15 seconds per move.
- On Render's free plan the server sleeps after 15 minutes with no one connected and takes about a minute to wake up.
- Chips and buy-ins live in memory: if the server restarts or sleeps, the night's numbers start over. Check Settle up before everyone leaves.
