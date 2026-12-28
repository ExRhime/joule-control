# Joule Control

A phone/laptop web app for your Breville Joule sous vide: live water
temperature, time left, start a cook, stop a cook. No coding, no
terminal, nothing to install on your phone.

It runs in **your own free Cloudflare account**. The first time you
open it, the app walks you through setup itself.

## Get your own copy (one click)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ExRhime/joule-control)

1. Click **Deploy to Cloudflare** above.
2. Sign in to Cloudflare, or create a free account (no website or
   domain needed). The flow will likely also ask you to sign in to
   GitHub, since it copies this repo into your account.
3. Cloudflare shows what it will create: a Worker named
   `joule-control` and its storage. Click **Deploy**.
4. When it finishes, open the address it gives you, like
   `https://joule-control.<your-subdomain>.workers.dev`.
5. Follow the setup steps **inside the app** (below). That's it.

Tip: bookmark that address on your phone, or use "Add to Home Screen"
so it feels like a real app.

## Setup inside the app (3 steps, about 2 minutes)

1. **Sign in** with your Breville+ email and password. It's used once
   to sign in to Breville and is never saved.
2. **Pick your Joule** from the list on your account.
3. **Choose an app PIN** (8+ characters). After that, setup locks
   permanently and the app just asks for your PIN.

## Requirements

- A **Breville Joule Sous Vide** or **Joule Turbo Sous Vide**, plugged
  in and connected to **Wi-Fi** in the Breville+ app (Bluetooth-only
  won't work — the app reaches it through Breville's cloud).
- A Breville+ account **without** multi-factor authentication (extra
  sign-in codes) turned on — this app can't sign in that way.
- A free [Cloudflare](https://dash.cloudflare.com/sign-up) account,
  and likely a free GitHub account for the deploy flow above.

## Using the app

- **Unlock** with the PIN you chose in setup. It stays unlocked on
  that device for 30 days; "Lock app" signs out immediately.
- The big number is the water temperature now; below it: status,
  target temperature, time left (counting down), and whether the
  Joule is online. It refreshes every 20 seconds.
- **Start a cook:** tap a preset chip or type a temperature, set
  hours/minutes (or tick "Just hold the temperature"), tap
  **Start cook**, confirm. Starting replaces any cook already
  running. For timed cooks the timer starts counting once the water
  is at temperature, like the Breville+ app.
- **Stop cook** ends the cook after a confirmation.
- °F/°C toggle is top-right of the status card.

**Food safety:** low temperatures need enough time to pasteurize, and
some foods aren't safe at the lowest settings — especially for
pregnant people, young kids, older folks, or anyone with a weakened
immune system. Check a trusted sous vide time/temp chart before
cooking at low temperatures.

## Privacy & security

- Your Breville password is typed into your own app page, sent only
  to Breville to sign in once, and never stored or logged.
- What the app keeps, in your own Cloudflare storage, is a Breville
  session token, your chosen Joule, and a scrambled (hashed) PIN.
  Nobody else — including whoever sent you this link — can reach
  your sous vide through it.
- Anyone with your app address still needs your PIN to see or control
  anything, and 5 wrong PIN tries lock the app for 15 minutes. Pick
  a PIN you don't use elsewhere.
- Setup locks after step 3, so nobody can re-point the app at a
  different Breville account without access to your Cloudflare.
- Want it gone? Delete the Worker in Cloudflare and change your
  Breville password; the stored session dies with the Worker.

## Resetting setup

New Joule, changed Breville password, or forgot your PIN? Setup
locks on purpose, so resetting means clearing the app's storage in
Cloudflare. This signs the app out of Breville and forgets the PIN;
your Breville account itself is untouched.

1. Cloudflare dashboard → **Storage & Databases → KV** → open the
   namespace bound to the app (the one the deploy button created).
2. Delete **all** keys in it (`config`, `refresh_token`, `id_token`,
   and any `pending_*` / `pin_attempts`).
3. Open the app address again — the setup wizard is back.

Forgot the PIN but nothing else changed? Same reset; there's no
back door, by design.

## Troubleshooting

- **"Breville didn't accept that email and password"** — check you
  can sign in to the Breville+ app with exactly those.
- **Multi-factor message** — turn MFA off in your Breville account
  settings, then redo setup step 1.
- **"No appliances on this account"** — add the Joule in the
  Breville+ app and connect it to Wi-Fi (not Bluetooth-only).
- **"No live report" / offline** — the Joule is likely unplugged or
  off Wi-Fi. Check the Breville+ app.
- **"Breville wouldn't renew the session"** — password changed or
  session expired; do the reset above and set up again.
- **Too many wrong PIN tries** — wait 15 minutes; it unlocks itself.
- **App says it needs KV storage bound as `RELAY_KV`** — only
  possible with a manual deploy; the Deploy button sets this up for
  you. Check Workers → joule-control → Settings → Bindings.

## Disclaimer

This is an **unofficial** project, not affiliated with, endorsed by,
or supported by Breville. It uses the same unofficial cloud API the
Breville+ app uses; Breville doesn't publish it and could change or
block it, in which case the app stops working until updated. Use at
your own risk, and never leave a cook unattended beyond what you'd
trust the official app with.
