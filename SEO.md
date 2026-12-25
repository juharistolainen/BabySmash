# SEO: the steps that need your accounts

The page itself is done: title, description, canonical URL, sharing tags, structured data,
`robots.txt` and `sitemap.xml` ship with the web build (`web/index.html`, `web/cloudflare/`).
These three steps need a login, so they are yours. Do them in this order, after the next
release has deployed the new page.

Before you start, check that the deploy worked:

```bash
curl -s https://babysmash.fun/robots.txt        # should end with the Sitemap line
curl -sI https://babysmash.fun/sitemap.xml      # 200, application/xml
curl -sI https://babysmash.fun/og.png           # 200, image/png
```

If `robots.txt` shows `Disallow` lines you did not write, Cloudflare is adding them. Turn that
off in the Cloudflare dashboard under Security > Bots (AI crawler policies and managed
`robots.txt`).

## 1. Google Search Console (about 20 minutes)

1. Open <https://search.google.com/search-console> and add a property. Choose **Domain** and
   enter `babysmash.fun`.
2. Google shows a TXT record that starts with `google-site-verification=`. In the Cloudflare
   dashboard, open the `babysmash.fun` zone, go to DNS > Records, and add a TXT record with
   name `@` and that value. Leave it there for good: Google re-checks it.
3. Back in Search Console, press **Verify**. It can take a few minutes.
4. Go to **Sitemaps** and submit `https://babysmash.fun/sitemap.xml`.
5. Go to **URL inspection**, enter `https://babysmash.fun/`, and press **Request indexing**.
6. On the same screen, press **Test live URL** and look at the screenshot and the HTML. The
   description text should be there.

Check back after a week. **Performance** shows which searches found the site, and **Pages**
shows whether the page is indexed.

To check the structured data, paste the URL into <https://validator.schema.org>. Google's own
Rich Results Test will say the page is not eligible for a rich result. That is expected: the
rich result needs real ratings or reviews, and the page has none. Never add invented ones.

## 2. Bing Webmaster Tools (about 15 minutes)

Bing matters more than its share of searches suggests, because Copilot answers from Bing's
index.

1. Open <https://www.bing.com/webmasters> and sign in.
2. Choose **Import from Google Search Console** and pick `babysmash.fun`. This copies the
   verification and the sitemap, so there is nothing else to set up.
3. If the import is not offered, add the site by hand and verify with the DNS option (a CNAME
   record in Cloudflare), then submit the sitemap under **Sitemaps**.
4. Go to **URL submission** and submit `https://babysmash.fun/`.

Later, the **AI Performance** report shows whether Copilot has cited the site.

## 3. GitHub repository (about 30 minutes)

AI assistants and search engines read the repository page, so it should say what the app is and
point at the website.

Set the description, website and topics (or use the gear next to **About** on the repo page):

```bash
gh repo edit juharistolainen/BabySmash \
  --description "Keyboard-smash game for babies and toddlers: every key press or tap makes shapes and sounds. Free web app and desktop app with Baby Lock." \
  --homepage "https://babysmash.fun" \
  --add-topic baby --add-topic toddler --add-topic kids-game --add-topic keyboard \
  --add-topic baby-lock --add-topic kiosk-mode --add-topic pwa --add-topic tauri \
  --add-topic svelte --add-topic macos --add-topic windows --add-topic linux
```

Then change the top of `README.md`. Today the first paragraph describes only the desktop app,
and the link to the web version first appears far down the page. Suggested opening:

```markdown
# BabySmash

A free game for babies and toddlers: every keyboard smash or screen poke bursts into colourful
shapes and playful sounds, and **Baby Lock** keeps little hands from leaving the app.

- **Play in the browser:** <https://babysmash.fun> (nothing to install, works offline once installed)
- **Desktop app for macOS, Windows and Linux:** [latest release](https://github.com/juharistolainen/BabySmash/releases/latest),
  with the strongest Baby Lock

Built with Tauri 2, SvelteKit and TypeScript.
```

Keep the demo GIF right below it.

## What was left out, and why

- **Listing sites and community posts** (AlternativeTo, Product Hunt, Show HN, Reddit): decided
  against.
- **`llms.txt`**: a 2026 study of 137,000 sites found almost no AI crawler requests for it, and
  Google ignores it.
- **FAQ structured data**: Google removed FAQ rich results in 2026.
- **IndexNow**: Google does not use it, and a one-page site changes rarely.
- **Invented ratings or reviews**: these risk a Google penalty.
