# Windows release path

For the Mac, see [Mac release path](release-mac.md).

`corepack pnpm --filter @teyrin/desktop pack:win` creates an unsigned development
installer. Treat it as an internal test artifact only.

Packing also runs `scripts/check-package-artifact.mjs` over the built ASAR,
which is the Appendix D packaging gate: it fails the build on provider tokens,
OAuth secrets, private keys, compiled tests or source maps, and warns on
`sourceMappingURL` comments left pointing at maps that are excluded from the
package. Run it directly against an installed archive when investigating a
build that is already on a machine:

```
node scripts/check-package-artifact.mjs "<install dir>/resources/app.asar"
```

The credential patterns deliberately require a plausible secret body rather than
a bare prefix, because Teyrin's own redaction code contains every prefix it
guards against.

Before a trusted distribution or any auto-update channel is enabled:

1. Obtain an approved code-signing certificate and store its material only in
   GitHub Actions secrets.
2. Configure the Electron Builder signing variables in the protected release
   environment.
3. Require a security review of updater configuration, release permissions, and
   rollback.
4. Publish a signed build from the protected release workflow and verify the
   Windows signature before release.

No certificate, credential, or signing key belongs in this repository.

## Microsoft Store

The free route, and the one planned for release: Microsoft signs the package, so
steps 1 and 2 above aren't needed. On Windows, with Developer Mode on:

- `corepack pnpm --filter @teyrin/desktop pack:store` makes the package to upload. Add
  `--trial` before the name is reserved.
- For the paid plans and cloud features listed on the Store, set
  `TEYRIN_BILLING_URL=https://billing.teyrin.app`,
  `TEYRIN_LICENCE_PUBLIC_KEY_FILE` to the production licence verification public
  key, and `TEYRIN_SYNC_URL=https://sync.teyrin.app` before packing. Check that the
  installed Store build shows the plans under **Settings → Plans & Usage** and
  opens the live checkout before submitting it.
- Use the same `TEYRIN_GOOGLE_CLIENT_SECRET_FILE` as the other production
  desktop releases for Google Workspace sign-in. Keep the source file outside
  the checkout.
- `node apps/desktop/scripts/windows-store.mjs try` installs it on that PC and checks
  that it opens and where its files went. `remove` takes it off.

The account, listing and what differs in that copy are in
[`store/microsoft-store.md`](store/microsoft-store.md); the test list is
[`store/windows-test.md`](store/windows-test.md). If the logo changes, run
`node scripts/windows-store-icons.mjs` in `apps/desktop`.

# Linux

`corepack pnpm --filter @teyrin/desktop pack:linux` makes `.deb` and `.rpm`
packages for x64 and ARM64. Run it on Linux; building the `.rpm` needs
`rpmbuild`. The same package check runs over both archives.

There is no AppImage on purpose. On Ubuntu 24.04 an AppImage only starts with
Chromium's sandbox turned off, and Teyrin does not ship without it. The packages
install the AppArmor profile that lets the sandbox run.

Set `TEYRIN_UPDATE_FEED_URL=https://download.teyrin.app/teyrin-linux-{arch}.json`
and `TEYRIN_UPDATE_PUBLIC_KEY_FILE` as for a Mac. One build serves both kinds of
processor, so Teyrin fills in `{arch}`. After uploading the packages, sign the
news of each with `release-feed.mjs announce` and upload the feeds last. Windows
works the same way with `teyrin-windows-{arch}.json`. Teyrin then shows the new
version and opens the download page; it installs nothing there itself.

Teyrin needs a keyring (GNOME Keyring or KDE Wallet). Without one it explains
that and closes, because it could not encrypt keys and chats.

The rest uses what desktops already ship, listed as recommended packages:

- Control of other apps: Python with GObject, AT-SPI and, on Wayland, the
  desktop's remote control prompt and PipeWire (`assets/helpers`). Wayland does
  not say where windows are, so controls are pressed through AT-SPI and a click by
  position always asks. There is no global stop key on Wayland; the Stop button
  runs through XWayland so that it can stay on top.
- The coding sandbox and Claude Code, Codex, Gemini or OpenCode: bubblewrap. A
  command allowed online is kept off Teyrin's own ports by the kernel, which needs
  Linux 6.7 or later; on an older one it is refused. Ubuntu only lets named
  programs use such a sandbox, so run its test as Teyrin:
  `sudo aa-exec -p teyrin -- sudo -u $USER -H env PATH=$PATH node --test test-dist/tests-main/linux-sandbox.test.js`
- Scanned pages: poppler and tesseract. Speech: whisper.cpp and a model, which the
  owner installs.

Look at it on a real desktop, not only under a virtual display. On Ubuntu's
Wayland session a hidden window never reports that it is ready, so 0.10.0 first
ran there with no window at all. A virtual machine on a Mac covers ARM64 only.
Give it more than 4 GB, or stop its desktop while packing: `rpmbuild` ran out.

Test an update as well as a fresh install (`dnf reinstall`, `apt-get install
--reinstall`): RPM runs the old version's removal script after installing the
new one.

# Android, on Google Play

1. The owner makes the upload key, once, in a terminal. It goes in
   `~/teyrin-release-keys` and is never replaced. Back that folder up.
   `node scripts/release-android.mjs keys`
2. Raise `versionCode` in `apps/android/app/build.gradle.kts`, then
   `corepack pnpm android:play`. It tests, builds, signs and checks the bundle.
3. Upload it to an internal test first. The listing, declarations and pictures
   are in [`store/google-play.md`](store/google-play.md).

Google re-signs what people install, so a Play copy won't install over one from
`android:deliver`. Remove that one and pair again.

# iPhone, on the App Store

The app is `apps/ios`: `TeyrinCore` holds everything but the screens and is tested
on the Mac with `swift test`. Prefix Xcode commands with
`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` where another toolchain
is selected. Archive with `CODE_SIGNING_ALLOWED=NO`, then sign while exporting
(`xcodebuild -exportArchive` with `-allowProvisioningUpdates`): signing the archive
itself asks for a registered phone. What the owner has to do first is in
[`store/app-store.md`](store/app-store.md).
