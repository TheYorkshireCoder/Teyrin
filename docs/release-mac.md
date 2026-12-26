# Mac release path

`corepack pnpm --filter @teyrin/desktop pack:mac` makes a local build. This page
is for a build other people can install. Steps marked **owner** need the owner's
Apple account, hosting or approval; only the certificate and the notarisation sign-in have been done.

## Once

1. **Owner:** join the Apple Developer Program and install a _Developer ID
   Application_ certificate in the login keychain.
2. **Owner:** store notarisation credentials in the keychain with
   `xcrun notarytool store-credentials teyrin-release --team-id 58RLF9J6YS`. It asks for them; nothing
   goes in this repository.
3. **Owner:** make the update key pair and keep the private key somewhere backed
   up and private. A lost key means released copies can't be updated; a leaked
   one is caught only by the Apple signature check.

   ```bash
   node apps/desktop/scripts/release-feed.mjs keys "$HOME/teyrin-release-keys"
   ```

4. **Owner:** choose an HTTPS address for the feed. It is fixed into every
   release, so it has to stay available. It must answer directly: Teyrin
   refuses a feed that redirects, so a GitHub "latest release" link won't work.
   The zip itself may redirect to another HTTPS address. The address is
   `https://download.teyrin.app/teyrin-mac-arm64.json`, served by the Cloudflare
   R2 bucket `teyrin-downloads`, because the site's host refuses files over
   25 MiB. Cloudflare does not cache `.json` files unless told to; keep it that
   way, or copies will miss new versions.
5. **Owner:** choose where feedback goes: an email address or a web page. The
   repository is private, so its issue page is no use to anyone else. Without
   one, the "Send feedback" button is left out.
6. **Owner:** approve [the privacy policy](PRIVACY.md) and publish it.
7. **Owner:** check the Google sign-in in Google Cloud → Google Auth Platform →
   Audience. While it says _Testing_, only people added there as test users can
   connect Gmail, Calendar or Drive, at most 100 of them, and each has to sign in
   again after seven days. Opening it to everyone needs Google's verification,
   because Teyrin asks to read Gmail and Drive. Start that well before launch.

## Each release

1. Raise `version` in `apps/desktop/package.json`, update `CHANGELOG.md`, commit,
   and run every check in `AGENTS.md`.
2. Build, sign and notarise from that clean commit:

   ```bash
   TEYRIN_NOTARIZE=1 APPLE_KEYCHAIN_PROFILE=teyrin-release TEYRIN_UPDATE_FEED_URL="https://download.teyrin.app/teyrin-mac-arm64.json" TEYRIN_UPDATE_PUBLIC_KEY_FILE="$HOME/teyrin-release-keys/teyrin-update-public.pem" TEYRIN_FEEDBACK_URL="mailto:hello@teyrin.app" TEYRIN_PHONE_LINK_URL="https://link.teyrin.app" corepack pnpm --filter @teyrin/desktop pack:mac
   ```

   This notarises the app and then the disk image, so it submits to Apple twice.

3. Prepare the update. It refuses an app that isn't signed, isn't notarised, was
   built with uncommitted changes, or has no update address:

   ```bash
   node apps/desktop/scripts/release-feed.mjs pack --app apps/desktop/release/mac-arm64/Teyrin.app --key "$HOME/teyrin-release-keys/teyrin-update-private.pem" --url "https://download.teyrin.app/Teyrin-<version>-mac-arm64.zip" --out apps/desktop/release/feed
   ```

4. On another Mac, or a new user account, install the DMG as a downloaded file
   and check that it opens without a security warning.
5. **Owner, or with the owner's approval:** upload the zip and DMG first, check
   what downloads against the local SHA-256, then upload the feed file last. From
   `services/phone-link`, once per file:

   ```bash
   npx --no-install wrangler r2 object put teyrin-downloads/<file> --file <path> --content-type <type> --remote
   ```

6. Put the version, size and SHA-256 of that DMG in `site/download.html`, then
   publish the site. Never replace a published file with a different one of the
   same name: raise the version.

   ```bash
   services/phone-link/node_modules/.bin/wrangler deploy --config site.wrangler.toml
   ```

7. Check that the previous release offers and installs the new one.

## How an installed copy decides

Released copies look at the feed when they open, about once an hour after that, and
whenever Settings → About is open. When there is something newer, "Update ready"
appears above Settings in the sidebar. Nothing is downloaded until the owner of
that computer chooses to install and confirms it. An update must be signed with the release key, be
newer, match the announced size and SHA-256, and carry the same Apple team and
app identifier as the running copy. The previous copy is kept for going back.

A copy built without an update address uses the owner's builds folder instead,
and so does any copy where a builds folder has been chosen.
Windows copies can't update themselves yet; see [the Windows path](release.md).
