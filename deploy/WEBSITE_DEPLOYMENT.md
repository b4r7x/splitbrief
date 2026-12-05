# Website Deployment

This runbook deploys the SPLITBRIEF website to production at
`https://splitbrief.b4r7.dev`. The website is a static Vite build. Only the
maintainer runs the deploy. The host resolves only after you
[connect the domain](#connect-the-domain).

## What is deployed and how

- One Cloudflare Worker: `splitbrief-website`. It has static assets only and no
  Worker script. Cloudflare serves the files of `website/dist/` from its edge.
- `website/wrangler.jsonc` configures the Worker: its name, the compatibility
  date, the asset directory `./dist` and `not_found_handling: "404-page"`. A
  request for a missing page gets `404.html` with status 404.
- `website/public/` holds three files that set the serving rules. Vite copies
  them into `dist/`. Wrangler reads them and does not upload them.
  - `_headers` puts six security headers on every response, redirects and the
    404 page included. Responses get
    `Cache-Control: public, max-age=0, must-revalidate`, except two paths:
    `/assets/*` caches for one year as `immutable`, and `/build-id` is
    `no-store`.
  - `_redirects` answers 301 from `/index.html`, `/docs`, `/docs/index.html`,
    `/docs/index`, `/docs/<guide>` and `/docs/<guide>/index.html` to the
    directory with its trailing slash. Cloudflare answers the other forms with
    a 307, for example `/404.html` to `/404`.
  - `.assetsignore` keeps the Playwright test copies (`/e2e-*`) out of the
    upload.
- The build reads `docs/` and `CHANGELOG.md` from the repository root, so it
  runs in a full checkout.
- The workflow `.github/workflows/deploy-website.yml` (Actions name
  **Deploy Website**) checks the request and the target commit. Then two jobs
  run on that commit at the same time: the website check
  `.github/workflows/website.yml`, and a build job. The build job builds the
  site and stores `website/dist/` as a run artifact. It has no access to the
  `production` environment or its secrets.
- The deploy job starts after both jobs pass. It downloads the artifact into
  `website/dist/`, installs Wrangler and runs `wrangler deploy` in `website/`.
  It runs no `npm ci` and no build, and it restores no npm cache. So no code
  from the website's dependencies runs in the job that has the Cloudflare
  secrets. In that job, only the deploy and rollback steps get the secrets.
- Each build writes a unique build identity, `<sha>-<run id>-<run attempt>`, to
  `/build-id`.
- The workflow then checks the live site. It first waits up to 5 minutes until
  `/build-id` serves the identity of this build. A redeploy of the live commit
  gets a new identity, so the previous version cannot pass this check. Then it
  runs `scripts/verify-website.sh` against the production origin.
- If the live check fails or is cancelled after a successful deploy, the
  workflow runs `wrangler rollback`. A Worker version holds its static assets,
  so the rollback restores the whole previous site.
- The Worker also answers on its `workers.dev` URL,
  `https://splitbrief-website.<subdomain>.workers.dev`, with the same version.

`website/site.json` is the one home of the public origin. The deploy job reads
the origin from the `site.json` of the commit that it deploys. The Worker
config names no host.

## Prerequisites

- A Cloudflare account.
- The `b4r7.dev` zone in that account before the first workflow run. See
  [Connect the domain](#connect-the-domain).
- Node 22.12 or later and npm for the manual deploy, and bash and curl for the
  check script.

## Maintainer setup, in order

Do the steps in this order. A workflow run before the domain reaches the Worker
fails the `/build-id` wait.

1. **GitHub environment.** Create the environment `production` in the
   repository settings. Add yourself as a required reviewer.
2. **Old secrets.** Delete the two secrets of the old image pipeline. No
   workflow reads them now. If the repository still has the container package
   `splitbrief-website` from that pipeline, delete it too.

   ```sh
   gh secret delete COOLIFY_TOKEN --env production
   gh secret delete COOLIFY_WEBHOOK_WEBSITE --env production
   ```

   In Coolify, delete the website's Docker Image resource, and revoke its API
   token if nothing else uses it.

3. **First deploy, by hand.** The first deploy creates the Worker, so it runs
   with your own Cloudflare login. Run it from the repository root of a clean
   checkout of `main`:

   ```sh
   npx --yes wrangler@4.171.0 login
   printf '%s\n' "$(git rev-parse HEAD)-manual-1" > website/public/build-id
   (cd website && npm ci --ignore-scripts && npm run build && npx --yes wrangler@4.171.0 deploy)
   ```

   Wrangler prints the `workers.dev` URL of the Worker. If the account has no
   `workers.dev` subdomain yet, Wrangler asks you to register one. Check the
   deploy, then delete the stamp. `website/public/build-id` is gitignored, and
   local builds do not need it.

   ```sh
   curl -fsS https://splitbrief-website.<subdomain>.workers.dev/build-id
   scripts/verify-website.sh https://splitbrief-website.<subdomain>.workers.dev
   rm website/public/build-id
   ```

   The first command prints the identity that you stamped.
4. **API token.** Create an account-owned API token with the Workers role
   **Editor**, scoped to the Worker `splitbrief-website`. That role can deploy
   the Worker, list its versions and roll it back. It cannot create or delete a
   Worker, which is why the first deploy uses your login. The token needs no
   zone permission. See
   [Workers roles](https://developers.cloudflare.com/workers/authorization/workers/).
   Store the token and your Cloudflare account ID as `production` environment
   secrets:

   ```sh
   gh secret set CLOUDFLARE_API_TOKEN --env production
   gh secret set CLOUDFLARE_ACCOUNT_ID --env production
   ```

5. **Domain.** Follow [Connect the domain](#connect-the-domain).
6. **First workflow run.** Follow [Run the deploy](#run-the-deploy). A green
   run proves that the token can deploy.

## Connect the domain

`splitbrief.b4r7.dev` has no DNS record today, and the `b4r7.dev` zone uses
Hostinger name servers. A Workers Custom Domain needs an active Cloudflare zone
([Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)).
A route also needs a proxied record in a Cloudflare zone
([Routes](https://developers.cloudflare.com/workers/configuration/routing/routes/)).
Below the Enterprise plan, Cloudflare onboards only a domain one level below a
public suffix, so the zone is `b4r7.dev`, not `splitbrief.b4r7.dev`.

**Owner decision: the zone move changes DNS for every `b4r7.dev` host.** On the
Free and Pro plans, the zone needs a full setup. You replace the Hostinger name
servers with the Cloudflare name servers. The move covers every `b4r7.dev`
host, not only this site: the apex, the mail records and your other sites under
`b4r7.dev`, also the sites that you move to Workers. Cloudflare then answers DNS
for all of them. The CNAME setup keeps the current name servers, but it needs a
Business or Enterprise plan. Read
[Full setup](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/)
and [CNAME setup](https://developers.cloudflare.com/dns/zone-setups/partial-setup/)
before you decide. To keep `b4r7.dev` at Hostinger, serve the site from a
domain that is already on Cloudflare, and follow
[Change the origin](#change-the-origin).

### Move the zone

Skip this part when `b4r7.dev` is already on Cloudflare.

1. In the Cloudflare dashboard, select **Onboard a domain** and enter
   `b4r7.dev`. See
   [Onboard a domain](https://developers.cloudflare.com/fundamentals/manage-domains/add-site/).
2. Compare the records that Cloudflare imported with the records at Hostinger:
   the apex, the mail records and every other host. Add each missing record.
   Give each record the proxy status that its host needs.
3. If DNSSEC is on for `b4r7.dev`, turn it off at the registrar before you
   change the name servers. Turn it on in Cloudflare after the zone is active,
   then add the DS record that Cloudflare shows at the registrar.
4. At the registrar, replace the Hostinger name servers with the two name
   servers that Cloudflare assigned. Wait until Cloudflare shows the zone as
   active.

### Zone settings

These settings apply to the whole zone, so they reach every proxied `b4r7.dev`
host.

- Turn **Always Use HTTPS** on.
- Turn **Email Address Obfuscation** off. Cloudflare turns it on for a new
  zone.
- Keep **Rocket Loader** off.
- Do not turn on Web Analytics with automatic setup for this host.
- Keep **Bot Fight Mode** off. It turns on JavaScript Detections for every host
  of the zone, and no rule can exempt a host from it.

The CSP in `website/public/_headers` allows scripts from the origin only
(`script-src 'self'`). The last four features insert scripts that this CSP
blocks. The
[CSP requirements](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/content-security-policies/#product-requirements)
list `'unsafe-inline'` for Scrape Shield, which holds Email Address
Obfuscation, `ajax.cloudflare.com` for Rocket Loader and
`static.cloudflareinsights.com` for Web Analytics. The "Bot products" row of
the same table covers JavaScript Detections. Do not widen the CSP for them.

### Attach the domain

Open **Workers & Pages**, select `splitbrief-website`, then
**Settings → Domains & Routes → Add → Custom Domain**. Enter
`splitbrief.b4r7.dev`. Cloudflare creates the DNS record and the certificate.

The site has no `www` host, so `www.splitbrief.b4r7.dev` gets no Custom Domain,
DNS record or redirect.

`website/wrangler.jsonc` names no route. So `wrangler deploy` leaves the Custom
Domain as it is, and the API token needs no zone permission. The Worker also
stays on its `workers.dev` URL.

### Check the domain

Run these checks, then run the workflow:

```sh
scripts/verify-website.sh https://splitbrief.b4r7.dev
curl -sI http://splitbrief.b4r7.dev/ | grep -iE '^(HTTP|location)'  # redirect to https://splitbrief.b4r7.dev/
```

## Run the deploy

1. Open **Actions → Deploy Website → Run workflow**.
2. Select the branch `main`. The workflow refuses every other ref.
3. Type `deploy` in `confirm_production`.
4. Leave `deploy_sha` empty to deploy `main` HEAD.
5. Approve the `production` environment when GitHub asks. GitHub asks after
   the website check and the build pass. The run keeps the build for 7 days.
   If you approve later, the deploy job fails before it deploys. Run the
   workflow again in that case.

The workflow refuses a SHA that has no green `CI` push run on `main`. `CI`
cancels a running push run when a newer push arrives, so an older SHA can have
no completed run. Deploy the newer SHA in that case.

The workflow also refuses a SHA without `website/wrangler.jsonc` or
`scripts/verify-website.sh`. A commit from before the move to Cloudflare has
neither, and this workflow cannot deploy it.

Before the deploy, the workflow runs the website check on the SHA: typecheck,
lint, structure checks, unit tests and e2e tests. One deploy runs at a time. A
second run waits until the first one ends.

Do not change the Worker's deployments by hand, with Wrangler or in the
dashboard, while a workflow run is in progress. The manual change becomes the
newest deployment. If the live check then fails, the automatic rollback gives
no version ID, so it restores the build of this run and not the version before
it. See [Rollback](#rollback).

## Check a deployed site

Run the check from the repository root. It checks a deployed origin and builds
nothing:

```sh
scripts/verify-website.sh https://splitbrief.b4r7.dev
scripts/verify-website.sh https://splitbrief-website.<subdomain>.workers.dev
```

The workflow runs the same script against production after each deploy. The
script prints one `PASS` or `FAIL` line per check. It exits with 1 if a check
fails, and with 2 if the argument is not an origin. It checks these points:

- `/`, `/docs/`, `/docs/getting-started/`, `sitemap.xml`, `robots.txt`,
  `llms.txt`, `favicon.svg` and `social.png` answer 200.
- A missing page and the unpublished guide `/docs/dogfooding/` answer 404 with
  the 404 page. The 404 page links its assets from `/assets/`, and they load.
- `/docs`, `/index.html`, `/docs/index.html`, `/docs/index`,
  `/docs/getting-started` and `/docs/getting-started/index.html` answer 301
  with a relative `Location`. `/404.html` answers 307 with the relative
  `Location` `/404`.
- A 200, a 301 and a 404 response carry all six security headers.
- HTML has exactly one `Cache-Control` line,
  `public, max-age=0, must-revalidate`. A hashed asset has exactly one,
  `public, max-age=31536000, immutable`.
- `/build-id` answers 200 with exactly one `Cache-Control` line, `no-store`,
  and `Content-Type: text/plain; charset=utf-8`.
- HTML is compressed with gzip, br or zstd.
- The CSP allows scripts from the origin only. The landing page has a JSON-LD
  block and no other inline script.

The `workers.dev` URL serves the same version as production. `npm run preview`
in `website/` does not apply `_headers`, `_redirects` or the 404 handling, so
the script fails there.

## Production verification

The workflow runs these checks itself. Run them by hand after a deploy or a
rollback:

```sh
O=https://splitbrief.b4r7.dev
curl -s -o /dev/null -w '%{http_code}\n' $O/                                   # 200
curl -sI $O/docs | grep -iE '^(HTTP|location)'                                 # 301, /docs/
curl -sI $O/index.html | grep -iE '^(HTTP|location)'                           # 301, /
curl -s -o /dev/null -w '%{http_code}\n' $O/docs/getting-started/              # 200
curl -s -o /dev/null -w '%{http_code}\n' $O/this-page-does-not-exist/          # 404
curl -s -o /dev/null -w '%{http_code}\n' $O/docs/dogfooding/                   # 404
curl -sI $O/404.html | grep -iE '^(HTTP|location)'                             # 307, /404
curl -sI $O/docs/getting-started | grep -iE '^(HTTP|location)'                 # 301, /docs/getting-started/
curl -sI $O/docs/getting-started/index.html | grep -iE '^(HTTP|location)'      # 301, /docs/getting-started/
curl -s -o /dev/null -w '%{http_code}\n' $O/robots.txt                         # 200
curl -s -o /dev/null -w '%{http_code}\n' $O/sitemap.xml                        # 200
curl -s $O/build-id                                                            # <commit SHA>-<run id>-<run attempt> of the deployed build
```

## Search engines

The maintainer does these steps once, after the first deploy:

1. Verify the domain in Google Search Console. Use the DNS TXT method, so no
   verification file goes into the site.
2. Submit the sitemap `https://splitbrief.b4r7.dev/sitemap.xml` in Search
   Console.
3. Open Bing Webmaster Tools. Import the site from Google Search Console, or
   verify it with a DNS TXT record. Submit the same sitemap.

## Rollback

A failed or cancelled live check rolls back automatically. The manual first
deploy gives the first workflow run a version to roll back to. If
`wrangler deploy` itself fails, the workflow does not roll back. Read
`/build-id` to see which build is live, and roll back by hand if you need to.

To roll back by hand, use one of these two ways.

**Redeploy an earlier commit.** Run the workflow again from `main`, type
`deploy`, and set `deploy_sha` to the full 40-character SHA of the last good
deploy. Its deploy run is in the **Deploy Website** history. The workflow
rebuilds that commit and passes it through the same gates: a green `CI` run,
the website check and the live check. The SHA must be from after the move to
Cloudflare.

**Restore an earlier version.** This way does not build, and it takes effect
at once. Run these commands in `website/`, with your Cloudflare login or with
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the environment:

```sh
npx --yes wrangler@4.171.0 versions list
npx --yes wrangler@4.171.0 rollback <version-id> --message "Roll back to <version-id>"
```

Without a version ID, Wrangler deploys the version of the deployment before
the newest one. After an automatic rollback, that is the build that failed.
Always give a version ID. Wrangler can roll back only to the 100 most recent
versions. The rollback restores the files too. It runs no check, so run
`scripts/verify-website.sh https://splitbrief.b4r7.dev` after it.
`/build-id` then shows the identity of the restored build.

## Change the origin

1. Edit `origin` in `website/site.json`. The build and the workflow read it
   from there. Merge the change to `main`.
2. Add the new host as a Custom Domain of `splitbrief-website`. Its zone must
   be on Cloudflare, as in [Connect the domain](#connect-the-domain). Apply the
   [zone settings](#zone-settings) to its zone.
3. Run the workflow. It builds with the new origin and checks the new host.
4. Remove the old Custom Domain, if the Worker has one. Delete its certificate
   under **SSL/TLS → Edge Certificates**.
5. Submit the new sitemap to the search engines.

## Publish the npm link

`npm.published` in `website/site.json` controls the install copy. While it is
`false`, the landing's npm tab says that the first npm release is coming and
links the GitHub repository. It shows no `npm install` command.

When it is `true`, the npm tab shows `npm install -g splitbrief` and links
`https://www.npmjs.com/package/splitbrief`. The JSON-LD and `llms.txt` also
name that URL.

After the first npm release, set it to `true`, merge the change to `main` and
run the workflow. Do not set it earlier: a visitor would get an install error.
