# Shift Tracker

A free iPhone app for tracking hours, pay, and payments for each of your bosses. It works offline, and your data stays on your phone.

## What it does
- **Two boss profiles**, each with its own name, phone number, color, and hourly rate (starts at $15/hr).
- **Clock in and out** with a live timer, plus a note about what you're doing.
- **Unpaid breaks**: tap Break and End break while you're clocked in, or type break minutes when you edit a shift.
- **Exact-minute pay**. You can change the rate for one shift without changing the boss's usual rate.
- **Add, edit, or delete shifts** by hand, for when you forget to clock in.
- **Text my hours**: pick the shifts and it writes the message for you, then opens Messages with your boss's number and the text filled in.
- **Paid tracking**: shifts go from Not sent → Waiting → Paid. "Owes you" always shows what each boss still owes.
- **Backup and restore** to a file, so a lost phone doesn't take your history with it.

## Put it on your iPhone (free, with GitHub Pages)

You only do this once.

1. Go to github.com and create a new repository called `shift-tracker`. It has to be **Public** for free GitHub Pages. Only the app's code is public. Your hours never leave your phone.
2. Upload the files: click **Add file → Upload files**, then drag in everything in this folder (`index.html`, `app.js`, `styles.css`, `sw.js`, `manifest.json`, and the `icons` folder). Click **Commit changes**.
3. Go to **Settings → Pages**. Under "Build and deployment", set Source to **Deploy from a branch**, Branch to **main**, and folder to **/ (root)**, then click **Save**.
4. Wait a minute or two. Your app will be at `https://YOUR-USERNAME.github.io/shift-tracker/`.
5. On your iPhone, open that link in **Safari**, tap **Share**, then tap **Add to Home Screen**.
6. Open **Shifts** from your home screen and set up your bosses.

> Important: always use the home screen icon. iPhone keeps the home screen app's data separate from Safari's, so hours you log in Safari won't show up in the app.

## Get notified when your boss texts "PAID"

Apple doesn't let web apps read texts, but the built-in **Shortcuts** app can. The app has step-by-step instructions under **Settings → Get pinged when a boss texts "PAID"**. In short:

Shortcuts → Automation → **+** → Message → Sender: your boss, Message Contains: `paid` → Run Immediately → Show Notification.

When the notification shows up, open the app and tap **Yes, paid** on the "Did ___ pay you?" card. You always confirm it yourself.

## Updating the app later
1. Change the files.
2. In `sw.js`, bump the version: `shift-tracker-v1` → `shift-tracker-v2`.
3. Upload the changed files to GitHub again.
4. Open the app on your phone while you have internet. Close it and open it again to load the new version. Your data stays.

## Testing on your PC
```powershell
python -m http.server 8123
```
Then open http://localhost:8123 in your browser. Data saved on your PC is separate from your phone.
