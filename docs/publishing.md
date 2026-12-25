# Publishing the BabySmash desktop app

Research note on getting release builds into the Microsoft Store, the Mac App Store, Ubuntu's App Center (Snap Store) and Homebrew, plus the direct-download signing they depend on.

**Researched:** 2026-12-23, for v1.0.2. Store rules and prices change, so recheck the linked pages before paying or submitting.
**Status:** nothing here has been set up or tested. Config and commands are drafts. Points marked *(inferred)* or *(unconfirmed)* are not backed by official documentation.

## Recommendation

| Channel | Verdict | Main blocker | Cost |
|---|---|---|---|
| macOS direct download (Developer ID, notarized) | **Do first** | Apple Developer account | US$99/year |
| Homebrew, own tap | **Do second** | None, but notarize first | Free |
| Snap Store (Ubuntu) | **Do** | Packaging work, name review | Free |
| winget (Windows) | **Do** | None found; signing advised | Free |
| Microsoft Store | **Do, once signing works** | Code signing, company verification | Free account, plus signing |
| Homebrew, official cask list | Later | Notarization and popularity | Free |
| Mac App Store | **Skip** for the full app | App Sandbox against Baby Lock | Included in the US$99 |
| Flathub | Optional, later | App ID and AI policy | Free |
| Launchpad PPA | Skip | Builders have no network | Free |

Suggested order: fix the shared items below, notarize macOS, open the tap, publish the snap, set up Windows signing, then submit to winget and the Microsoft Store.

## Where we are now

- Pushing a `v*` tag runs `.github/workflows/release.yml`, which builds and attaches files to a GitHub Release: `.dmg` and `.app.tar.gz` (Apple Silicon only), NSIS `.exe` and `.msi` (x64), `.deb` and `.AppImage` (amd64).
- macOS builds are signed ad hoc (`APPLE_SIGNING_IDENTITY: "-"`) and not notarized, so users must choose **Open Anyway**.
- The release workflow does not sign the Windows installers.
- The Linux job builds on Ubuntu 22.04. That is the right baseline: Tauri advises building on the oldest system you support, because newer glibc versions break older systems ([Tauri Debian](https://v2.tauri.app/distribute/debian/)).

## Fix before any store

1. **Decide on the bundle identifier.** `com.babysmash.app` ends in `.app`. The Tauri CLI warns that this conflicts with the macOS bundle extension, and Flathub rejects such IDs. Changing it makes macOS treat BabySmash as a new app: saved preferences and the Accessibility grant are lost *(inferred)*. It is cheapest to change before the first store release.
2. **Set the publisher.** Without `bundle.publisher`, Tauri derives `babysmash` from the identifier, which clashes with the product name in the Microsoft Store ([Tauri](https://v2.tauri.app/distribute/microsoft-store/)).
3. **Set `bundle.category`,** for example `Education` or `Entertainment`. Do not pick a game category (see Microsoft Store).
4. **Commit the `LICENSE` file,** so stores and packagers can confirm the MIT licence.
5. **Publish a short privacy policy.** BabySmash collects nothing, so most stores may not demand one, but it is a children's app and reviewers may ask. One page saying so is enough.
6. **Prepare listing assets:** a short and a long description, a square icon, at least four screenshots, and a support contact.

```json
{
  "bundle": {
    "publisher": "Ristolainen OÜ",
    "category": "Education",
    "license": "MIT",
    "homepage": "https://github.com/juharistolainen/BabySmash"
  }
}
```

## macOS

### Direct download: Developer ID and notarization

Source: [Tauri macOS signing](https://v2.tauri.app/distribute/sign/macos/).

1. Join the [Apple Developer Program](https://developer.apple.com/programs/whats-included/) (US$99/year). Enrol as the company if its name should appear as the developer.
2. As the Account Holder, create a **Developer ID Application** certificate and export it as a `.p12`.
3. Create an App Store Connect API key (`.p8`) for notarization.
4. Set up the Mac that runs the release job. The private keys stay on it; GitHub never gets them:
   - The certificate and its private key go in the login keychain. Creating the certificate in Xcode on that Mac does this.
   - The API key goes in `~/.appstoreconnect/private_keys/AuthKey_<key ID>.p8`, readable only by you (`chmod 600`).
5. Rehearse locally before touching the workflow. macOS may ask to let `codesign` use the key: choose **Always Allow**, or the runner will hang on the same prompt.

   ```bash
   export APPLE_SIGNING_IDENTITY="Developer ID Application: … (TEAMID)"
   export APPLE_API_KEY="<key ID>" APPLE_API_ISSUER="<issuer ID>"
   npm run tauri:build -- --target aarch64-apple-darwin --bundles app,dmg

   app=src-tauri/target/aarch64-apple-darwin/release/bundle/macos/BabySmash.app
   codesign --verify --deep --strict --verbose=2 "$app"
   xcrun stapler validate "$app"
   spctl --assess --type execute --verbose=4 "$app"
   ```

   Tauri only warns when notarization credentials are missing, so always run the checks.
6. Go through `docs/macos-keyboard-lock-qa.md` on that build. Whether the event tap and the Logi Options+ helper need extra entitlements under the hardened runtime is *(unconfirmed)*.
7. Add the same three values as GitHub Actions **variables** (Settings > Secrets and variables > Actions > Variables): `APPLE_SIGNING_IDENTITY`, `APPLE_API_KEY` and `APPLE_API_ISSUER`. The release job stops before building if one is missing or Apple rejects the key.
8. After the first notarized release, remove the "Open Anyway" text from the Homebrew cask and the tap's README.

The release job runs on a self-hosted runner in a public repository, on the Mac that holds the signing keys. Never let pull request code run on that machine.

**Intel Macs:** releases are Apple Silicon only. To support both, build with `--target universal-apple-darwin` after adding the `x86_64-apple-darwin` Rust target.

### Mac App Store: not viable for the full app

- Apple requires the App Sandbox (guideline 2.4.5). Our own research found active event taps unreliable in the sandbox (`docs/macos-keyboard-lock.md`).
- Guideline 2.5.9 rejects apps that alter or disable native interface behaviour, which is what Baby Lock does.
- Pausing Logi Options+ through a helper shell is very unlikely to work in the sandbox *(inferred)*.

Source: [App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/).

A reduced edition without keyboard capture might pass. It would need:

1. An app record in App Store Connect, with a bundle ID matching `identifier`.
2. **Apple Distribution** and **Mac Installer Distribution** certificates, and a Mac App Store provisioning profile.
3. An entitlements file with `com.apple.security.app-sandbox`, and a build with the tap and helper code removed.
4. Packaging and upload ([Tauri App Store guide](https://v2.tauri.app/distribute/app-store/)):

   ```bash
   npm run tauri build -- --bundles app --target universal-apple-darwin
   xcrun productbuild --sign "<Mac Installer Distribution identity>" \
     --component "src-tauri/target/universal-apple-darwin/release/bundle/macos/BabySmash.app" \
     /Applications BabySmash.pkg
   xcrun altool --upload-app --type macos --file BabySmash.pkg \
     --apiKey "$KEY_ID" --apiIssuer "$ISSUER_ID"
   ```

5. The listing, privacy answers, age rating and review. The Kids Category is optional. It bans links out of the app and purchases unless they sit behind a parental gate, and restricts third-party analytics and ads.

## Homebrew

### Own tap: available now

Source: [Homebrew taps](https://docs.brew.sh/How-to-Create-and-Maintain-a-Tap).

1. Create a public repo named `homebrew-tap` with a top-level `Casks/` folder (`brew tap-new juharistolainen/homebrew-tap` scaffolds it).
2. Add `Casks/babysmash.rb`:

   ```ruby
   cask "babysmash" do
     version "1.0.2"
     sha256 "<sha256 of the dmg>"

     url "https://github.com/juharistolainen/BabySmash/releases/download/v#{version}/BabySmash_#{version}_aarch64.dmg"
     name "BabySmash"
     desc "Keyboard smash play for babies"
     homepage "https://github.com/juharistolainen/BabySmash"

     livecheck do
       url :url
       strategy :github_latest
     end

     depends_on arch: :arm64

     app "BabySmash.app"

     # Confirm with: brew generate-zap babysmash
     zap trash: [
       "~/Library/Caches/com.babysmash.app",
       "~/Library/WebKit/com.babysmash.app",
     ]
   end
   ```

3. Check it with `brew style` and `brew audit --cask --online juharistolainen/tap/babysmash`, then install, launch and uninstall it.
4. Users install it with:

   ```bash
   brew tap juharistolainen/tap
   brew trust --tap juharistolainen/tap
   brew install --cask juharistolainen/tap/babysmash
   ```

   Current Homebrew requires users to trust third-party taps explicitly.
5. For each release, update `version` and `sha256`. A final step in the release workflow can do this.

Notarize first. A tap may carry an unnotarized app, but macOS still blocks its first launch, and the old `--no-quarantine` workaround is reported as removed.

### Official cask list: later

- The app must pass Gatekeeper without workarounds, so notarization is mandatory ([Acceptable Casks](https://docs.brew.sh/Acceptable-Casks)).
- It must be notable: 75 stars, 30 forks or 30 watchers. If we submit it ourselves, the bar is **225 stars, 90 forks or 90 watchers** ([policy](https://docs.brew.sh/Package-Acceptance-Policy)). The repo had 1 star and no forks on 2026-12-23.
- When it qualifies: open a pull request to `Homebrew/homebrew-cask` with the same cask. New casks there get automatic version bumps by default.

## Windows

### Code signing

The Microsoft Store requires it, and it makes direct downloads and winget safer to run.

- **Azure Artifact Signing** (formerly Trusted Signing) is the best fit: from US$9.99/month with no hardware token. Organisations in the EU are eligible; individuals only in the US and Canada. It needs a paid Azure subscription, and identity validation takes 1 to 30 business days ([FAQ](https://learn.microsoft.com/en-us/azure/artifact-signing/faq), [quickstart](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart)). Confirm that Ristolainen OÜ qualifies before subscribing.
- **An OV or EV certificate** from a certificate authority also works. EV no longer skips SmartScreen, so it is not worth paying extra for.
- **SmartScreen warnings do not vanish at once.** Reputation builds over time for every certificate type, so sign every release with the same identity ([Microsoft](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation)).

Tauri setup ([guide](https://v2.tauri.app/distribute/sign/windows/)): run `cargo install artifact-signing-cli`, set `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` and `AZURE_TENANT_ID` as secrets, then add:

```json
{
  "bundle": {
    "windows": {
      "signCommand": "artifact-signing-cli -e https://weu.codesigning.azure.net -a <account> -c <profile> -d BabySmash %1"
    }
  }
}
```

### Microsoft Store

Tauri builds only EXE and MSI installers, not MSIX, so BabySmash would be an **EXE or MSI app**: we host the installer, and the Store tests it and links to it.

**List it as an app, not a game.** Policy 10.2.9 allows hosted EXE/MSI installers only for *non-gaming* products; games must use the Store's own package types (10.2.5). "Education" or a family category fits a toddler toy, but Microsoft could disagree. If so, we would need an MSIX package made outside Tauri.

Other requirements ([Store policies](https://learn.microsoft.com/en-us/windows/apps/publish/store-policies), [certification](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msi/app-certification-process)):

- The installer **and every executable file in it** are signed by a certificate authority in Microsoft's Trusted Root Program.
- The installer runs silently and contains everything, including WebView2.
- The download URL is a versioned, direct HTTPS link, and the file never changes after submission.
- If the product is directed at children under 13, tell Microsoft in Partner Center (10.10.6, in the advertising section; BabySmash has no ads).

Steps:

1. Register a **company** account at <https://storedeveloper.microsoft.com>. It is free through that entry point. Verification needs a D-U-N-S number or registry documents and a work email on the company's domain, and takes 2 to 5 business days ([details](https://learn.microsoft.com/en-us/windows/apps/publish/partner-center/open-a-developer-account)). An individual account cannot be converted later.
2. Reserve the name BabySmash as a new *EXE or MSI app*.
3. Add `src-tauri/tauri.microsoftstore.conf.json`, which bundles WebView2 and makes the installer much larger:

   ```json
   {
     "bundle": {
       "windows": { "webviewInstallMode": { "type": "offlineInstaller" } }
     }
   }
   ```

4. Build it on Windows:

   ```bash
   npm run tauri build -- --no-bundle
   npm run tauri bundle -- --config src-tauri/tauri.microsoftstore.conf.json
   ```

5. Upload the installer under a versioned name that differs from the normal one. GitHub Release links redirect to a download server; whether the Store accepts that as a "direct link" is *(unconfirmed)*. Our own HTTPS host is the fallback.
6. Submit the URL, architecture `x64`, and the silent switch `/S` (NSIS). MSI uses `/qn` by default.
7. Complete the listing, the personal information question, the age rating questionnaire, and at least one screenshot (four or more recommended).
8. In the certification notes, explain Baby Lock: what it does, and that holding Esc for 2 seconds unlocks it.
9. Submit. Certification takes up to 3 business days. Each update needs a new versioned URL and a new submission.

### winget

Source: [winget submission](https://learn.microsoft.com/en-us/windows/package-manager/package/repository).

1. Create the manifest and open the pull request to `microsoft/winget-pkgs`:

   ```powershell
   winget install wingetcreate
   wingetcreate new https://github.com/juharistolainen/BabySmash/releases/download/v1.0.2/BabySmash_1.0.2_x64-setup.exe
   ```

   Suggested ID: `Ristolainen.BabySmash`. For an NSIS installer (`nullsoft`), winget adds the silent switches itself.
2. Test with `winget validate <manifest folder>` and, from the repo, `.\Tools\SandboxTest.ps1 <manifest folder>`.
3. Wait for the automatic checks and a moderator. Answer promptly: requests waiting on the author close after 10 days.
4. For later releases: `wingetcreate update Ristolainen.BabySmash -v <version> -u <url> --submit`, which can run in CI with a GitHub token.

The docs we read do not require signing, but the installer must pass a Defender scan.

## Ubuntu

### Snap Store (App Center)

Source: [Tauri Snapcraft guide](https://v2.tauri.app/distribute/snapcraft/). It uses `core22`; the draft below moves to `core24`, which the [GNOME extension](https://ubuntu.com/docs/snapcraft/latest/reference/extensions/gnome-extension) supports.

1. Create an Ubuntu One account, then:

   ```bash
   sudo snap install snapcraft --classic
   snapcraft login
   snapcraft register babysmash
   ```

   New names have been reviewed by hand since 2024, with a target reply within two working days ([announcement](https://forum.snapcraft.io/t/manual-review-of-all-new-snap-name-registrations/39440)). Whether that still applies is *(unconfirmed)*. A name can't be changed later.
2. Add `snap/snapcraft.yaml` (**untested draft**):

   ```yaml
   name: babysmash
   base: core24
   version: '1.0.2'
   summary: Keyboard smash play for babies
   description: |
     Every key press and tap bursts into colourful shapes and playful tones.
     Hold Esc for two seconds to leave Baby Lock.
   license: MIT
   grade: stable
   confinement: strict

   platforms:
     amd64:
     arm64:

   apps:
     babysmash:
       command: usr/bin/babysmash
       desktop: usr/share/applications/BabySmash.desktop  # check the real name in the .deb
       extensions: [gnome]
       plugs:
         - audio-playback   # Web Audio
         - network-status   # reported as needed by WebKitGTK on core24

   parts:
     babysmash:
       plugin: dump
       source: .
       build-snaps:
         - node/22/stable
         - rustup/latest/stable
       build-packages:
         - build-essential
         - dpkg
         - libayatana-appindicator3-dev
         - librsvg2-dev
         - libssl-dev
         - libwebkit2gtk-4.1-dev
         - libxdo-dev
       override-build: |
         set -eu
         rustup default stable
         npm ci
         npm run tauri build -- --bundles deb
         dpkg -x src-tauri/target/release/bundle/deb/*.deb "$CRAFT_PART_INSTALL/"
   ```

3. Build and try it, then test on a second machine:

   ```bash
   snapcraft pack
   sudo snap install --dangerous ./babysmash_1.0.2_amd64.snap
   snap run babysmash
   ```

   Check sound, emoji, fullscreen and Baby Lock, in both Wayland and X11 sessions.
4. Release to a test channel, then promote:

   ```bash
   snapcraft upload --release=edge babysmash_1.0.2_amd64.snap
   snapcraft release babysmash <revision> stable
   ```

5. Fill in the listing at <https://snapcraft.io/snaps>.
6. For CI, create a limited token with `snapcraft export-login` and store it as `SNAPCRAFT_STORE_CREDENTIALS` ([guide](https://ubuntu.com/docs/snapcraft/latest/how-to/publishing/authenticate/)). Build arm64 on GitHub's `ubuntu-24.04-arm` runner.

**Don't oversell Baby Lock on Linux.** Wayland, Ubuntu's default session, has no standard always-on-top request, so that part probably has no effect there *(inferred)*. System shortcuts are not blocked on Linux at all. The listing should say so.

### Alternatives

- **GitHub Releases** (`.deb`, `.AppImage`): already working. No automatic updates.
- **Our own apt repository:** a signed repo on static hosting would give `.deb` users updates. We would have to maintain a signing key and the hosting.
- **Launchpad PPA:** impractical. Its builders have no network access, so every npm and Cargo dependency would have to be bundled into the source package, along with a recent enough Rust.
- **Flathub** ([requirements](https://docs.flathub.org/docs/for-app-authors/requirements)):
  - The ID can't end in `.app`. We must also control the domain it names, or use a form like `io.github.juharistolainen.BabySmash`.
  - Builds are offline, so npm and Cargo sources must be listed in the manifest.
  - AI-generated code must be disclosed. The manifest itself must contain no AI-generated or AI-assisted content, and AI tools must not open the pull request. **A person has to write that submission,** and reviewers may still decline it.

## Release checklist, once the channels exist

1. Bump the version in `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`, and update `CHANGELOG.md`.
2. Start the self-hosted Mac runner and push the `v*` tag.
3. Check signatures: `codesign`, `spctl` and `stapler` on macOS, `signtool verify /pa /v` on Windows.
4. Install and smoke-test each platform. On macOS, run the Baby Lock QA checklist.
5. Update the Homebrew tap (`version`, `sha256`).
6. Upload the snap to `edge`, test it, and promote it to `stable`.
7. Run `wingetcreate update`.
8. Submit the new versioned installer URL in Partner Center.

Never replace a file on a published release: Homebrew and winget check its hash, and the Microsoft Store forbids changes. Publish a new version instead.

## Open questions

- Do we change the bundle identifier before the first store release?
- Is Ristolainen OÜ the publisher everywhere, and does it have a D-U-N-S number and an email address on its own domain?
- Does the Microsoft Store accept GitHub Release URLs, and BabySmash as a non-game?
- Does Baby Lock still work in a notarized build with no extra entitlements?
- Does the draft snap build, and is sound allowed under strict confinement?
- Do we want Intel Mac and Arm Linux builds?
