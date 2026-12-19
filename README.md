# 2027 km in 2027 — with Strava sync

Your challenge dashboard, plus a small server that reads your activities from Strava:

- **Connect with Strava** once. Your runs, rides and swims sync in, with distance, moving time, pace, average and max heart rate, and elevation.
- **Paste a Strava share link** (`https://strava.app.link/…` or `strava.com/activities/…`) and the form fills itself in.
- **Auto-sync:** turn it on in Settings and Strava tells the site whenever you upload a new activity.

Everything runs on Cloudflare's free plan and Strava's free API. Only your own Strava account can sign in: the first account to connect owns the site.

## Set it up (about 15 minutes)

You need [Node.js](https://nodejs.org) 20 or newer and a free [Cloudflare account](https://dash.cloudflare.com/sign-up).

**1. Install and sign in to Cloudflare**

```bash
cd challenge-2027-strava
npm install
npx wrangler login
```

**2. Create storage for your activities**

```bash
npx wrangler kv namespace create DATA
```

Copy the `id` it prints into `wrangler.toml`, replacing `REPLACE_WITH_KV_ID`.

**3. Deploy once to get your address**

```bash
npx wrangler deploy
```

It prints something like `https://challenge-2027.yourname.workers.dev`. Keep that address.

**4. Create your Strava API app** at <https://www.strava.com/settings/api>

- Application name: anything, e.g. "2027 challenge"
- Category: Training
- Website: your address from step 3
- Authorization Callback Domain: just the host, e.g. `challenge-2027.yourname.workers.dev` (no `https://`)

Strava then shows a **Client ID** and a **Client Secret**.

**5. Give the site your Strava keys**

Put the Client ID in `wrangler.toml`, replacing `REPLACE_WITH_CLIENT_ID`. Then store the secret, and any random phrase for auto-sync, without putting them in a file:

```bash
npx wrangler secret put STRAVA_CLIENT_SECRET
npx wrangler secret put WEBHOOK_VERIFY_TOKEN
npx wrangler deploy
```

**6. Use it**

Open your address, press **Connect with Strava** and allow access. Your activities sync in. Then open **Settings and backup → Turn on auto-sync**.

## Good to know

- Strava's free limits are about 100 requests per 15 minutes and 1,000 a day. A sync of a whole year uses only a few.
- Tokens, activities and settings live in your Cloudflare KV storage. Your Client Secret never reaches the browser.
- **Re-sync the whole year** in Settings re-reads every activity from 1 January of your challenge year, for example after editing activities on Strava.
- To run it on your computer: create a `.dev.vars` file with `STRAVA_CLIENT_SECRET=…` and `WEBHOOK_VERIFY_TOKEN=…`, set your Strava app's callback domain to `localhost`, and run `npm run dev`.
- Strava's terms ask apps to show "Powered by Strava" and not share your data with others. The page does the first; keep the site to yourself for the second.
