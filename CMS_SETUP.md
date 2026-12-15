# Website editor setup

The public website remains a static GitHub Pages site. The editor at `/admin/`
uses Decap CMS and stores content and uploaded photos in this repository. A
small Cloudflare Worker handles GitHub OAuth; the worker's client secret and
state-signing key are never stored in the website or repository.

## 1. Deploy the OAuth worker

Create a free Cloudflare account if needed, install Node.js, then run:

```sh
cd oauth-worker
npx wrangler login
npx wrangler deploy
```

The deploy output includes a URL like
`https://davince-visuals-cms-auth.<account>.workers.dev`. Keep this URL handy.

## 2. Register a GitHub OAuth app

In GitHub, create an OAuth App with:

- **Homepage URL:** `https://davincevisuals.com`
- **Authorization callback URL:** `https://davince-visuals-cms-auth.<account>.workers.dev/callback`

Replace `<account>` with the Cloudflare account subdomain from the worker URL.
Store the app's client ID and client secret as Worker secrets; do not commit
them:

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put STATE_SECRET
```

Use the corresponding values when prompted. Generate a unique, random
`STATE_SECRET` (at least 32 random bytes). The worker only grants editor access
to the GitHub usernames listed in `ALLOWED_GITHUB_USERS` in `wrangler.toml`.
Keep that list limited to trusted repository maintainers.

After adding or changing secrets, deploy again:

```sh
npx wrangler deploy
```

## 3. Connect the CMS to the worker

Edit `admin/config.yml` and replace
`https://REPLACE-WITH-CLOUDFLARE-WORKER-URL` with the exact deployed Worker URL,
without a trailing slash. Commit the change to `main`.

The CMS requests only the `public_repo` GitHub scope. GitHub still checks that
the signed-in account has write permission to this repository before it can
publish edits.

## Editing content

Visit `https://davincevisuals.com/admin/`, sign in with the allowed GitHub
account, and edit homepage text, portfolio images, services, and testimonials.
You can also update the three products in the software store. Uploaded images
are stored in `uploads/`. Saving content commits the changes to the repository;
GitHub Pages then republishes the site.

GitHub Pages and the CMS are free for this public repository. Cloudflare's
Worker has a free tier; provider limits and policies may change.

## Local checks

```sh
cd oauth-worker
npm test
```
