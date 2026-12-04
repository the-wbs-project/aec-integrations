# Hosts and keys

Two procedures for the public site's edge. Both used to live only inside the one-time launch
runbook, [`launch-cutover.md`](./launch-cutover.md), which is now historical (AECI-2368).

Keep the `##` headings stable. Other docs cite them by name.

---

## Add or remove a hostname in the WAF rules

**When:** a hostname starts serving the app (a new `custom_domain` on an `aeci-web-*` Worker), or
one stops.

**Why it is a step at all.** The rate-limit and scraper rules on the `aecintegrations.com` zone
are host-scoped (`docs/waf-rate-limits.md` "Scope"). DNS does not carry them. A hostname that
starts serving the app is unprotected until it is in all three expressions. The 2026-07 launch
missed this step, and production ran with no rate limit and no scraper block for months
(AECI-659). The metric did not show it: `aeci.waf.ratelimit.blocked` reads about 0 for "no rules"
exactly as it does for "no attacks".

**Steps.**

1. **Make a new migration directory.** Copy the newest one,
   [`scripts/ops/2026-09-waf-prod-host-removal/`](../../scripts/ops/2026-09-waf-prod-host-removal/README.md)
   (AECI-807), to `scripts/ops/<year>-<month>-waf-<what>/`. In its `rules.mjs`, set `OLD_HOSTS` to
   the host set that is live now and `NEW_HOSTS` to the set you want. The new `before` must equal
   the previous directory's `after`. Leave the older directories as they are: each is the record
   of one migration, and `apply.mjs` aborts on a live rule that matches neither `before` nor
   `after`.
2. **Get the credentials.** `CF_ZONE_ID` and a `CF_WAF_API_TOKEN` with Zone WAF Edit, scoped to the
   `aecintegrations.com` zone in **The WBS Project** account. The copied README's "Credentials"
   section has the commands. The token is not `CF_ANALYTICS_API_TOKEN` and not
   `CF_PURGE_API_TOKEN`. Neither has WAF permission.
3. **Run the five steps** from the new directory's README, in order: `verify.mjs`, `snapshot.mjs`,
   `apply.mjs` (a dry run), `apply.mjs --apply`, then `verify.mjs` again. Keep the snapshot file:
   it is the rollback.
4. **Check the result.** `verify.mjs` must report `403` for the scraper user agent and `200` for
   the browser user agent on every host in the new set. Then filter Cloudflare
   **Security → Events** to the new host.
5. **Record it.** Update the host set in `docs/waf-rate-limits.md` §1 and §2 and its "Deployed
   state" section, with the date, in the same PR as the new directory.

Do this before anything announces the host, not after.

---

## Rotate `INDEXNOW_KEY`

**When:** you need a key value you can read back, or you suspect the key is wrong.

Rotation is a normal operation, not a repair. IndexNow verifies ownership by fetching
`<key>.txt` from our host at submission time, so a new key is valid as soon as the SSR Worker
serves the new file. Nothing registers the key with Bing or anyone else (AECI-826).

**Why you would rotate.** Cloudflare and GitHub store secrets write-only. `wrangler secret list`
and `gh secret list` return names, never values. So once the key is set, the only ways back to
its value are your password manager or a rotation. The key set at the 2026-07 launch was never
recorded, so its value is unrecoverable. Rotation is also the only way to test the key: a
rate-limited submission returns HTTP 429 **before** IndexNow fetches `<key>.txt`, so a wrong key
and a throttle look the same from our side.

**Steps.**

1. Generate the key. Put it in the password manager now, before anything else.

   ```bash
   openssl rand -hex 16
   ```

2. Set the GitHub secret, and paste the key when asked.

   ```bash
   gh secret set INDEXNOW_KEY_PRODUCTION
   ```

3. Run the production promote. Approve its `deploy-prod-workers` job in the Actions UI. It waits
   for Chris (AECI-1239). The run pushes the secret to **both** `aeci-api-production` and
   `aeci-web-production`. They match because both push steps read the same
   `${{ secrets.INDEXNOW_KEY_PRODUCTION }}` in the same run.

   ```bash
   gh workflow run promote-to-prod.yml
   ```

4. Check that the SSR Worker serves the file. Set `INDEXNOW_KEY` in your shell to the new key
   first. Expect `200`.

   ```bash
   curl -sI "https://www.aecintegrations.com/$INDEXNOW_KEY.txt"
   ```

5. After the next daily send (00:20 UTC, `indexnow-send.yml`), check that
   `aeci.indexnow.submit{source:runner,outcome:ok}` is non-zero. **Nothing before this step proves
   the channel works.** If it is refused instead, see `docs/runbooks/alerts.md` "IndexNow
   submissions refused".

**In-flight URLs are unaffected.** URLs wait in the `indexnow_queue` D1 table until the daily send.
The batch route reads the key from the API Worker at that moment and hands it to the runner, so a
rotation between a promote and the send simply sends under the new key. The runner holds no copy
of the key.
