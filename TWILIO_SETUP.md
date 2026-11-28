# Setting up Twilio for Punchcard

Twilio gives Punchcard its own phone number, so it can text your bosses and receive their "PAID" replies.

**Your server:** https://punchcard.riot72286.workers.dev

**Cost:** pay-as-you-go. Roughly $1–2 a month for the number, about a penny per text, plus a one-time US texting registration fee. Check Twilio's pricing page for exact numbers.

---

## 1. Sign up
1. Go to **twilio.com** and click **Sign up**. Verify your email and your own cell number.
2. The free trial gives you some credit, but **trial accounts can only text numbers you've verified**, and every text starts with "Sent from your Twilio trial account". That's fine for testing on your own phone. To text your bosses, click **Upgrade** and add a small balance.

## 2. Get a phone number
1. In the Twilio Console, go to **Phone Numbers → Manage → Buy a number**.
2. Pick a local number with **SMS** checked, then buy it.

## 3. Register for US texting (required)
US carriers block texts from unregistered numbers. In the Console, go to **Messaging → Regulatory Compliance** (it may be called "US A2P 10DLC").
- Register as a **Sole Proprietor**, since you're one person without a business tax ID.
- When it asks about your campaign:
  - **Use case:** account notifications / work-hour updates
  - **Sample message:** `Hi Mike! I just clocked out. Fri 11/27: 9:00am–1:30pm = 4h, $60.00. Reply PAID once you've paid.`
  - **How people opt in:** `My two employers agreed in person to receive texts about the hours I worked for them.`
- Approval usually takes a few days, sometimes a couple of weeks. You can do steps 4 and 5 while you wait.

## 4. Send replies to Punchcard
1. Go to **Phone Numbers → Manage → Active numbers** and click your number.
2. Under **Messaging Configuration → A message comes in**, choose **Webhook**, and enter:
   `https://punchcard.riot72286.workers.dev/api/twilio/inbound`
   Set the method to **HTTP POST**.
3. Click **Save**.

## 5. Give your keys to the Punchcard server
Your **Account SID** and **Auth Token** are on the Twilio Console home page.

In PowerShell, in the `C:\Shift Manager Project` folder, run these one at a time. Each one asks you to paste or type a value, which stays hidden:

```powershell
npx.cmd wrangler secret put TWILIO_ACCOUNT_SID
```
```powershell
npx.cmd wrangler secret put TWILIO_AUTH_TOKEN
```
```powershell
npx.cmd wrangler secret put TWILIO_FROM
```

For `TWILIO_FROM`, type your Twilio number like this: `+15551234567`.

Never paste these keys into a chat, an email, or a file in this project.

## 6. Check it works
1. Open Punchcard and go to **Settings → Auto-texting**. It should say **Ready · texts come from +1…**
2. Test on yourself: temporarily set a boss's phone number to your own cell, clock in, then clock out. You should get the text about 10 seconds later.
3. Reply **PAID** from your phone. You should get a notification, and Punchcard shows "says you got paid".
4. Change the boss's number back.

## 7. Tell your bosses
- Ask them to save the Punchcard number as a contact, for example "Your Name – Hours".
- When they've paid you, they reply **PAID**.
- For anything else, they should text your real number. Replies to the Punchcard number do show up in the app, but you might not see them right away.
