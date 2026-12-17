# ElecWhat - Simple desktop WhatsApp client for Linux
<p align="center">
<img width="400" alt="elecwhat" src="https://github.com/user-attachments/assets/3a352d5b-04a8-4e90-a063-330b706d096c" />
</p>

## Features
* Desktop notifications
* Calls / Videos calls working (you need to join WhatsApp Web Beta)
* Tray icon with unread count, [custom tray icons](#custom-icons)
* Custom keyboard shortcuts ([default](https://github.com/piec/elecwhat/blob/master/src/keys.mjs))
* Custom CSS
* Spellcheck
* [Command line](#command-line) & [D-Bus](#d-bus) interface to show/hide/toggle window
* Opens `whatsapp://` links
* Dock unread count badge
* Very stable, I have been running it for 1+ year without crash/freeze
* Can be trusted:
  * Code easy to review - ~1200 lines of code currently in src*
  * Automatically built by GitHub Actions (CI)
* Preserve window position
* [Custom user scripts](#user-scripts)
* Supports Wayland or X11
* Translated in English, French, German, Italian and Portuguese

## Install

### Ubuntu/Kubuntu:
* [Snap](https://snapcraft.io/elecwhat)
* **or** [Buildkite deb]
* **or** .deb file in [Releases]
* **or** AppImage in [Releases] with `--no-sandbox` because of [issue]
* **or** Flatpak in [Releases]

### Arch Linux:
* [AUR package]: `yay -S elecwhat-bin`
* **or** Pacman package in [Releases]
* **or** AppImage in [Releases]
* **or** Flatpak in [Releases]

### Debian:
* [Buildkite deb]
* **or** .deb file in [Releases]
* **or** AppImage in [Releases]
* **or** Flatpak in [Releases]

### Fedora:
* [Buildkite rpm]
* **or** rpm file in [Releases]
* **or** AppImage in [Releases]
* **or** Flatpak in [Releases]

## Configuration

The file is [JSONC](https://code.visualstudio.com/docs/languages/json#_json-with-comments):
JSON with `//` and `/* */` comments and trailing commas allowed.

`config.json` in the config directory:
* `~/.config/elecwhat/`
* snap: `~/snap/elecwhat/current/.config/elecwhat/`
* flatpak: `~/.var/app/fr.carru.elecwhat/config/elecwhat/`

An invalid file is reported at startup, with the choice to continue with the default config or quit.

This is an example, not a list of defaults:

```jsonc
{
  "log-level": "info",
  "notification-prefix": "elecwhat - ",
  "hide-notification-previews": false,
  "mute-notifications": false,

  "quit-on-close": false, // default: true on GNOME, false elsewhere
  "show-at-startup": false,
  "close-chat-on-hide": true, // close the open chat when the window is hidden

  "dbus": true,
  "register-url-scheme": true, // handle whatsapp:// links
  "refresh-autostart": true, // keep the "Start on login" entry up to date

  "url": "https://web.whatsapp.com/",
  "retry-interval": 15000, // ms between retries

  "menu-bar": true,
  "menu-bar-auto-hide": true,

  "keys": {
    "C ArrowDown": {
      "whatsappAction": "GO_TO_NEXT_CHAT"
    }
  },
  "esc-toggle-window": false,

  "css": [
    "span { font-size: small !important; }",
    "https://gist.githubusercontent.com/piec/3f9a198a7694f1df37895ee3faee9b6e/raw/whatsapp-test.css",
    "file://~/mysheet.css"
  ],

  "spellcheck": true,
  "spellcheck-languages": ["en-US", "fr"],

  // Omit user-agent to use the Electron-derived default.
  "user-agent": "Custom Agent/1.0",
  "open-dev-tools": false,

  "scripts": [
    // <config directory>/user-scripts/myscript.js
    "${userData}/user-scripts/myscript.js"
  ],
  "icons-directory": "/path/to/custom-icons"
}
```

Use **Open Configuration** in the tray menu or native application menu (File) to open the actual file in your default editor; it creates an absent file without replacing existing contents. Malformed JSONC or a non-object document at launch prompts you to quit or continue with defaults, without overwriting the broken file. Saves preserve comments and unrelated settings; a malformed file must be repaired before settings can be saved.

### When saved changes apply

ElecWhat watches `config.json` (and, for a symlink, its current target) and applies each valid save without restarting:

* **Live**, without reloading WhatsApp: `mute-notifications`, `hide-notification-previews`, `notification-prefix`, `quit-on-close` (next close), `close-chat-on-hide` (next hide), `log-level` (a `--log-level` argument still wins), `menu-bar`, `menu-bar-auto-hide`, `open-dev-tools` (ignored with `DEBUG=1`), `spellcheck-languages`, `dbus`, `retry-interval` (an already scheduled retry keeps its delay), `icons-directory`, `keys`, `esc-toggle-window` and `css` (ElecWhat replaces only the stylesheets it inserted).
* **After a page reload**: `url`, `user-agent` and `scripts`. ElecWhat asks before reloading, with **Later** as the default, because a reload can interrupt calls and discard unsent drafts. Later keeps the current page; newer saves replace the pending change, and saving the old values cancels it. **Reload to Apply Changes** (tray or File menu, shown while changes are pending), tray **Reload** or **View > Reload** applies the latest saved values. Open calling windows keep their user agent until they are reopened; `url` stays restricted to the WhatsApp origin described below.
* **Next launch**: `show-at-startup`, `register-url-scheme`, `refresh-autostart` and `spellcheck` (a window construction setting). Startup visibility from `quit-on-close` also applies at the next launch.

Malformed, non-object, unreadable or temporarily missing files are ignored and the last valid settings stay active until a valid save. Comment-only or unchanged saves apply nothing. A notification control that could not be saved stays active for this session even when other settings are edited later; an invalid privacy value keeps the current choice. Referenced script, stylesheet and icon files are not watched, and saving an unchanged `config.json` applies nothing. A page reload rereads `scripts` and `css` files. Icon lookups are cached, including missing icons, so edits to an icon file take effect after `icons-directory` changes or ElecWhat restarts.

### Startup, defaults and trust

* `url` defaults to `https://web.whatsapp.com/`. Choosing a startup path/query is an explicit trust choice: use only a URL you intend to load. Only HTTPS URLs on the exact `https://web.whatsapp.com` origin are accepted, without credentials or whitespace/control characters; invalid values fall back to the default. This is not a setting for arbitrary websites. Scripts run in the trusted application page, so review custom code and remote stylesheets before enabling them.
* `retry-interval` is milliseconds, default **15000**. It must be a finite number greater than zero and at most 2147483647; invalid values (including numeric strings) fall back to 15000.
* `register-url-scheme` defaults to **true** and attempts to register ElecWhat for `whatsapp:` links at startup. Set it to `false` to skip that attempt at the next launch; it does not undo an existing desktop handler registration. Package/desktop integration also affects handler availability.
* `show-at-startup` defaults to **true**. `quit-on-close` defaults to **true on GNOME**, **false elsewhere**; enabling it also requests a visible startup window before CLI visibility flags are applied. The tray's **Quit on close** control applies on the next close when successfully saved; its startup visibility effect applies at the next launch.
* `dbus`, `menu-bar`, `menu-bar-auto-hide`, `spellcheck`, `close-chat-on-hide` and `refresh-autostart` default to **true**; `esc-toggle-window` and `open-dev-tools` default to **false**. Spellcheck languages default to preferred system languages (or `en-US` if none are available). The default notification prefix is empty; default log level is `info`.

On a cold launch, `--quit` exits without creating a window. `--hide` starts hidden and takes precedence over `--show`/`--toggle`; either of those starts visible. Without these flags, startup visibility uses configuration. A valid `whatsapp:` deep link supplies the initial WhatsApp URL; cold-launch visibility still follows those rules.

When already running, another invocation with `--quit` quits the existing instance. A valid `whatsapp:` link navigates and shows/restores its window before visibility flags are considered. Otherwise `--hide` hides, `--toggle` toggles visibility, and `--show` (or no flag) shows/restores it. `--log-level=debug` (or another supported log level) overrides configuration on cold launch; a second invocation does not reconfigure logging.

### Customization and invalid values

`scripts` and `css` default to empty arrays. Scripts run in listed order, then CSS is applied in listed order after application loading. Each failing entry is logged and skipped independently. Script entries must end in `.js` and resolve lexically beneath `${userData}/user-scripts/`; nested paths and names such as `..valid.js` work, while escaping `..` segments and sibling directories are rejected. This check intentionally permits symlinked files and directories, including targets outside that tree. It is entry-path containment, not a symlink security boundary; trust every script and symlink target you configure. Scripts are loaded from configured entries, not automatically discovered.

CSS entries can be inline text (including `a:hover` selectors), HTTPS URLs, or file URLs. `file://~/mysheet.css` expands the home shorthand; ordinary file URLs support spaces, Unicode and percent encoding. HTTP URLs are not fetched as stylesheets. `icons-directory` defaults to `${userData}/user-icons`.

Fallbacks are applied where values are consumed, not by a global schema: a non-array `scripts`/`css` value is ignored, and non-string array entries are skipped. A non-object (or array/null) `keys` value becomes an empty override, retaining default shortcuts. A blank or non-string `icons-directory` uses the default directory. Invalid retry, user-agent and privacy values use the defaults described here. Other legacy settings are not uniformly type-validated; use the documented types rather than relying on coercion or a universal invalid-value fallback.

### Recovery and manual retry

Initial loading briefly displays a local **Connecting** document before navigating to WhatsApp. Retry keeps that local document visible while navigation is pending. After **10 seconds without a main-frame commit**, it offers **Still connecting** and manual **Retry**, without aborting the outstanding request. A main-frame commit cancels that deadline even if images or other resources remain slow.

A failed main-frame load displays the local offline page with manual **Retry** and one pending automatic retry after `retry-interval`; another failure schedules one again. A renderer crash offers manual retry only. Retry navigates to the configured startup URL. Failures of the local recovery document do not recursively trigger recovery. Recovery does not delete your session or automatically reload a healthy committed page.

### Native desktop controls

The tray menu and native application menu (File) provide **Open Configuration**, **Reset Window Placement**, **Hide Notification Previews** and **Mute Notifications**, plus **Reload to Apply Changes** while page settings are pending. The tray menu also has **Reload**, **Clear cache…**, **Start on login** and **About**; **Reload** and **Clear cache…** use the same reload as **View > Reload**, so they also apply pending page settings. The tray remains an entry point when the application menu is hidden (GNOME may need the AppIndicator extension above).

* **Hide Notification Previews** (`hide-notification-previews`, default **false**) immediately hides sender/message details in newly created desktop notifications, using generic content instead.
* **Mute Notifications** (`mute-notifications`, default **false**) immediately suppresses ElecWhat's desktop notifications, including load-failure and clear-cache notifications. It does not mute WhatsApp's in-page sounds, calls or system audio. Neither privacy toggle changes unread counts. Both controls apply live and attempt to save; a warning means the setting is active now but was **not saved** and will be lost on restart.
* The tray tooltip shows `elecwhat (N)` for unread messages, or `elecwhat` at zero. Counts come from WhatsApp's favicon updates and depend on desktop tray support; no separate setting or restart is needed.
* Normal window bounds and maximized state are remembered in `persistent-state.json`. The initial size is **1099 × 800**, reduced to fit the work area; missing/off-screen placement is centered on the primary display. Restored bounds are constrained to available work areas. **Reset Window Placement** immediately restores a visible, unmaximized default placement and saves it, without deleting the session. Wayland compositors may ignore requested positions; exact placement is not guaranteed.
* Application zoom is remembered in `persistent-state.json` as `zoom-factor`, default **1**, valid from **0.25 through 5** inclusive; invalid saved values use 1. Native View menu zoom controls and their keyboard shortcuts apply immediately and save application zoom. Local recovery pages stay at zoom 1 and do not overwrite the remembered application zoom.

### User agent

By default, the user agent is a reduced Linux Chrome string derived from the Chromium major version bundled with the running Electron: `Chrome/<major>.0.0.0`, rather than a pinned browser version. A `user-agent` override must be a nonblank string without control characters and is used verbatim after an approved page reload (see above), for the page's first request, `navigator.userAgent`, favicon downloads and new windows alike; invalid overrides fall back to that default. This describes the user-agent string only; no client-hint behavior or live WhatsApp compatibility is promised. Calls/video calls and other live WhatsApp behavior require separate account/hardware testing.

## Command line

Run on an already running instance:
* `elecwhat` or `elecwhat --show`: show the window
* `elecwhat --hide`, `elecwhat --toggle`, `elecwhat --quit`
* `elecwhat whatsapp://send?phone=...`: open a `whatsapp://` link

Other options:
* `--log-level=debug` (`trace`, `debug`, `info`, `warn`, `error`)
* `--ozone-platform=wayland` or `--ozone-platform=x11`: force Wayland or X11

(snap: `elecwhat`, flatpak: `flatpak run fr.carru.elecwhat`)

## D-Bus

Name `fr.carru.elecwhat`, object `/fr/carru/elecwhat`, interface `fr.carru.elecwhat`, methods:
* `Show`: show and raise the window
* `Hide`: hide the window
* `ToggleVisibility`: show or hide the window, returns whether it is now visible
* `Visible`: returns whether the window is visible
* `Quit`: quit the app

For example, to bind a global shortcut to:
```
gdbus call --session --dest fr.carru.elecwhat --object-path /fr/carru/elecwhat --method fr.carru.elecwhat.ToggleVisibility
```

## User scripts

JavaScript files run in the WhatsApp Web page once it is loaded.

They must be in `user-scripts/` in the config directory
and listed in `scripts` in `config.json`, where `${userData}` is replaced by the config directory.

## Custom icons

Tray icons are read from `user-icons/` in the config directory (or `icons-directory`). The naming scheme is based on WhatsApp Web favicon urls:
* `app.png` during startup
* `favicon.png` when there is no unread
* `f01.png` where fXX.png is the number of unread

See [examples](https://github.com/piec/elecwhat/issues/30#issuecomment-3470456738).


## Build from source

```
npm ci
npm start                       # run from the checkout
npx electron-builder --linux dir   # or AppImage, deb, rpm, pacman, tar.xz, snap
./build-flatpak.sh --install    # flatpak, see flatpak/
```

## Not planned
* Multi account
* Complex features
* Other OS support, official apps already exist. Porting would probably be easy though thanks to electron.

[Buildkite deb]: https://buildkite.com/organizations/piec/packages/registries/elecwhat-deb
[Buildkite rpm]: https://buildkite.com/organizations/piec/packages/registries/elecwhat-rpm
[Releases]: https://github.com/piec/elecwhat/releases
[AppIndicator]: https://extensions.gnome.org/extension/615/appindicator-support/
[issue]: https://github.com/electron/electron/issues/41066
[AUR package]: https://aur.archlinux.org/packages/elecwhat-bin
