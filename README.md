# Punchcard

An iPhone app for tracking hours, pay, and payments for each of your bosses. It works offline, and it can text your hours to your bosses automatically.

**Live app:** https://punchcard.riot72286.workers.dev

## What it does
- **Two boss profiles**, each with its own name, phone number, color, and hourly rate (starts at $15/hr).
- **Clock in and out** with a live timer and a note about what you're doing.
- **Unpaid breaks** and **exact-minute pay**. You can change the rate for one shift.
- **Add, edit, or delete shifts** by hand.
- **Send to boss**: one tap texts your hours from your Punchcard number.
- **Texts on clock-out**: when you clock out, the boss gets a summary 10 seconds later. You can tap Undo to stop it. Turn it on or off per boss.
- **PAID replies**: when a boss replies PAID, your phone gets a notification, and you tap **Yes, paid** to mark it.
- **Works offline**: texts wait and send once you're back online.
- **Backup and restore** to a file.

## How it's built
- `public/` is the app. Your hours are saved only on your phone.
- `src/worker.js` is a small server on Cloudflare's free plan. It sends texts through Twilio, receives replies, and sends notifications. It only stores your bosses' names and numbers, and replies you haven't read yet.
- Secrets (server password, Twilio keys, notification key) are stored in Cloudflare, never in this repo.

## Install on your iPhone
1. Open **https://punchcard.riot72286.workers.dev** in **Safari**.
2. Tap **Share**, then **Add to Home Screen**.
3. Open **Punchcard** from your home screen. Always use the icon, because the home screen app keeps its own data.
4. Set up your bosses. Then go to **Settings → Auto-texting**, sign in with your server password, and tap **Turn on notifications**.

## Twilio
See [TWILIO_SETUP.md](TWILIO_SETUP.md).

## Updating
1. Edit the files. If you changed anything in `public/`, bump `CACHE` in `public/sw.js`.
2. Deploy:
   ```powershell
   npx.cmd wrangler deploy
   ```

## Testing on your PC
Create a `.dev.vars` file with test values (it's git-ignored), then run:
```powershell
npx.cmd wrangler dev
```
Open http://localhost:8787.
