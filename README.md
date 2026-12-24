# Jellyfin-Tuned (Jellyfin plugin)

Radio and live TV pages for the Jellyfin web UI, plus a simpler Music page, tidier TV and Movies sections, a Request link, a Get apps page and a few home page touches. Called Tuner before 1.0; the code and URLs still use that name.

> Built with Claude for my own server and shared as is. Tested on Jellyfin 12.4 (web UI, Jellyfin Desktop, Jellyfin Media Player, Android app). Issues and pull requests are welcome.

![The Radio page: a tuning dial, genre buttons, the station list and the player with the song playing](screenshots/radio.webp)

## Contents

- [What it adds](#what-it-adds)
- [Screenshots](#screenshots)
- [Install](#install)
- [Settings](#settings)
- [Station list format](#station-list-format)
- [Details](#details)
- [How it works](#how-it-works)
- [Build and release](#build-and-release)

## What it adds

Every part is off until you set it up.

**Pages**

- **Radio:** your own internet radio stations on a tuning dial, grouped by genre. Favorites, search, a dice for a random station, song titles, a mini player and media keys.
- **Jamendo:** Creative Commons music by genre, with **Keep** to save a track to your library (when the artist allows it).
- **Surf TV:** flip channels like cable. Free channels from Dispatcharr and antenna channels from an HDHomeRun. Pausing (or the browser pausing it in a background tab) shows a play button, and coming back picks up live again.
- **Your own channels (optional):** turn a playlist of movies and shows into an always-on Surf TV channel. It plays shuffled around the clock, everyone sees the same thing at the same time, and an "Up next" card runs between shows. Give a channel dates and it's only there in season. Nothing runs while nobody watches.
- **Music (optional):** Search (with All / Artists / Albums / Songs filters and a dice that plays a random song), Catalog (with a **New playlist** card), Now Playing (with lyrics) and Radio tabs, plus **DJ Mode** when set up. A heart on every song line, genres link to their page, and the song on Jellyfin's media bar opens Now Playing. Optional **Don't see a song? Request it** box: Spotify and YouTube links go to a Discord channel through a webhook only the server knows.

**Sections**

- **TV:** one link with **Surf**, **Guide** and **Classics** tabs (Classics is a TV library you pick). Networks show as colored name tiles instead of logos, which most small networks don't have.
- **Movies:** **Library** and **Classics** tabs for a second movie library.
- **Books:** a store-like page for books. Search millions of them (the [Hardcover](https://hardcover.app) catalog, with covers, ratings and series), open one, and press **Get it**: [Bookshelf](https://github.com/pennydreadful/bookshelf) (a revival of Readarr) finds a copy and downloads it into your library, like Radarr does for movies. The book's page follows it from "Looking for a copy" to downloading (with the file's name, and **Wrong book? Try another copy**) to **Read**, which opens it on your reading site (Calibre-Web, for example). Everyone signed in can add books, up to a daily limit.
- **Request:** a link to your Seerr or Jellyseerr site. Opens inside Jellyfin when both share a site (`requests.example.com` and `example.com`, https), otherwise in a new tab. Searches that find nothing offer **Can't find it? Request it**.

- **Get apps:** a row in the settings menu (avatar -> Profile, Display ...) opening the apps you list, the ones for the device you're on first. GitHub projects get their newest release's file for that device.

**Watch together**

- **SyncPlay chat:** people in the same SyncPlay group get a chat in a column beside the video (the player shrinks to make room). Full screen turns it into a bubble; elsewhere in Jellyfin it floats in the bottom right with an unread count. Its group button opens SyncPlay's menu to get back to the video.
- **Shared videos:** anyone in the group can share a YouTube or Twitch link (the chat's share button, or **Watch together** on a message with a link). It opens for everyone where the movie plays, with the chat beside it. YouTube stays in step: anyone's play, pause or seek reaches everyone. Twitch and YouTube live just play live.

**Home and everywhere**

- Recently Added rows rotate to the next posters every couple of minutes.
- Seasonal tiles in My Media (a collection that shows only between two dates).
- Library tiles get a new picture every few days.
- The player's controls stay up while the mouse rests on them.
- A floating **back to top** button on long pages.
- **Item art on hover (optional):** resting the mouse on a poster loads that movie or show's background art, so its page opens with the art already there. One at a time, after a short rest, never on touch.
- **Smooth scrolling (optional):** the mouse wheel glides the page and eases to a stop, like [lenis.dev](https://lenis.dev). Boxes that scroll on their own, touch screens, the TV layout and "reduce motion" (unless you choose otherwise) keep normal scrolling.
- **Shorter "Next episode" countdown (optional):** Jellyfin counts down the whole credits before the next episode, often a minute or more. This counts a set number of seconds instead (15 by default) and then starts it. Hide in the popup still lets you watch the credits; people with auto-play off are left alone.

**Works in** web-based apps: browsers, Jellyfin Desktop (and the older Jellyfin Media Player), and the official Android and iPhone apps. Native TV apps (Android TV, Roku, Apple TV) draw their own screens and won't show it.

## Screenshots

Taken on my own server, which also runs a custom theme ([Fretzflix Night](https://github.com/coltonfretz/fretzflix-theme)), so the colors and logo are mine. The plugin's pages pick up whatever theme you use.

**Surf TV:** flip through channels with up and down, grouped by genre.

![Surf TV: a channel playing, the channel list beside it and genre buttons below](screenshots/surf.webp)

**TV section:** Surf, Guide and Classics as tabs under one TV link.

![The TV section's Guide tab: programs on now and coming up](screenshots/guide.webp)

![The TV section's Classics tab: a library of old cartoons and shorts](screenshots/classics.webp)

**Music:** Search, Catalog, Now Playing and Radio tabs, with a Spotlight album up top.

![The Music page's Catalog tab: a Spotlight album, playlists and albums by decade](screenshots/music.webp)

**Jamendo:** Creative Commons music by genre, one track after another.

![Jamendo on the Radio page: genre buttons and the player](screenshots/jamendo.webp)

**Request:** a search that finds nothing offers a way to ask for it.

![A search with no results and a "Can't find it? Request it" button](screenshots/request-search.webp)

**Watch together:** the SyncPlay group's chat beside the video; the player shrinks to make room.

![A SyncPlay movie playing with the group chat in a column on the right](screenshots/together-chat.webp)

A YouTube video shared from the chat plays for the whole group, kept in step. Hide is just for you; Stop ends it for everyone.

![A shared YouTube video (Worlds 2026 semifinal) with Hide and Stop for everyone above it and the chat beside it](screenshots/together-youtube.webp)

Elsewhere in Jellyfin the chat floats in the corner, with a button back to the group's video.

![The home page with the group chat floating in the bottom right and a "Back to the group's video" button](screenshots/together-floating.webp)

## Install

Needs Jellyfin 12.2 or newer.

**From the catalog (gets update notices)**

1. Dashboard -> Plugins -> **Repositories** -> add `https://raw.githubusercontent.com/coltonfretz/jellyfin-tuner/main/manifest.json` (name it `Jellyfin-Tuned`).
2. Dashboard -> Plugins -> **Catalog** -> Jellyfin-Tuned -> Install.
3. Restart Jellyfin.

**By hand:** unzip `Jellyfin.Plugin.Tuner.dll` from [Releases](https://github.com/coltonfretz/jellyfin-tuner/releases) into `<plugins>/Jellyfin-Tuned_<version>/` (`/config/plugins` in the Docker image) and restart.

Then set it up in Dashboard -> Plugins -> Jellyfin-Tuned and reload the web UI.

## Settings

Six tabs. **Turn off the pages** (below them) hides everything without uninstalling.

**Radio & TV**

| Setting | What it does |
|---|---|
| Station list URL | Your stations as an M3U file ([format](#station-list-format)). Empty: no radio. |
| Jamendo client ID | Free from [devportal.jamendo.com](https://devportal.jamendo.com). Client ID only, never the secret. Empty: no Jamendo. |
| Keep folder | A writable folder inside a Music library, e.g. `/media/Music/Jamendo`. Empty: no Keep. |
| Dispatcharr URL + API key | Surf TV's free channels and guide. The key never reaches browsers. |
| Channels from playlists | `number=name\|playlist\|dates`, separated by semicolons, e.g. `3=Holiday\|Holiday Channel\|12-01..01-01`. The playlist's picture is the logo. Everyone with an account can watch what's in it, whatever libraries they can see. |
| HDHomeRun address | Surf TV's antenna channels, e.g. `http://192.168.1.50`. |
| Antenna hide / rename | Hide by number (`7.3,23.3`); rename (`7.1=PBS;12.1=NBC`). |

**Layout**

| Setting | What it does |
|---|---|
| Music page | On/off, plus the fewest songs that count as an album (default 4). |
| DJ Mode: helper address | Where [Fretzpod](https://github.com/coltonfretz/fretzpod)'s DJ helper answers, as this server reaches it. Adds a DJ Mode tab: songs that go together, each blended into the next. Empty: no tab. |
| TV section | On/off, plus the TV library for the Classics tab. |
| Movies section | On/off, plus the movie library for the Classics tab. |
| Request site address | Your Seerr or Jellyseerr address. Empty: no Request link. |

**Books**

| Setting | What it does |
|---|---|
| Books page | On/off. The link appears once the three below are set. |
| Hardcover API token | Free, from hardcover.app, Settings, Hardcover API. Search and book pages. Never reaches browsers. |
| Bookshelf address + API key | As the server reaches it (`http://bookshelf:8787`). Set Bookshelf up like Radarr: download client, root folder, Prowlarr. The key never reaches browsers. |
| Reading site address | Where people read, e.g. your Calibre-Web. Empty: no Read button. |
| Books per person per day | Default 10; 0 for no limit. |

**Home**

| Setting | What it does |
|---|---|
| Rotate Recently Added | On/off and how often (20 s minimum); optionally spread music artists out. |
| Seasons | `Name=MM-DD..MM-DD;...`, both days included (`Holidays=12-01..01-05`). Name is a collection. |
| Hide the Collections library | Keeps the all-year Collections tile out of My Media. |
| Library tile pictures | Days between new pictures; 0 = never (use 0 if you uploaded your own). |
| Smooth scrolling | On/off: the wheel glides the page instead of jumping. Off by default. A second box glides even on devices set to reduce motion (Windows: animation effects off). |
| Shorter "Next episode" countdown | On/off plus seconds (5-120, default 15): when the credits start, the next episode begins after this many seconds instead of at the end of the file. Off by default. Browser, desktop and Android apps. |
| Item art on hover | On/off: load a poster's backdrop while the mouse rests on it. Learns the backdrop's size from the first item page opened. Off by default. |

## Station list format

An M3U file the server can reach:

```
#EXTM3U
#EXTINF:-1 tvg-chno="1100" tvg-logo="http://example.com/logos/soma-metal.png" x-genre-color="#8E24AA",Metal · SomaFM Metal Detector
https://ice1.somafm.com/metal-128-mp3
```

- **Name** is `Genre · Station`; the part before ` · ` is the genre.
- **`tvg-chno`** (required): the dial number. Keep it stable; favorites use it.
- **`tvg-logo`** (optional): the station's picture (PNG, JPEG, GIF, WebP and the like; SVG isn't shown).
- **`x-genre-color`** (optional): the genre's `#RRGGBB` color, on any one of its stations.

[radio-browser.info](https://www.radio-browser.info) has a free API to build a list from.

**Apps**

| Setting | What it does |
|---|---|
| Get apps | On/off: the Get apps row in everyone's settings menu. |
| Apps | Name, a one-line note, a link, and the devices it's for (Android, iPhone and iPad, Windows, Mac, Linux, TV). **Web app** adds the add-to-home-screen steps on phones. For a GitHub project: **Count test versions as the newest**, and **Always use this exact link** to hand out one specific download. Starts with Jellyfin's own apps. |

**Watch together**

| Setting | What it does |
|---|---|
| Chat for SyncPlay groups | On/off: the chat for everyone in a SyncPlay group. Each person also needs SyncPlay access (Dashboard -> Users -> the person). |

## Details

**Music page**

- Genres come from the songs' own tags. Genres under 8 albums share a **More genres** tile.
- Decades with under 16 albums fold into one "Before ..." row.
- Daily picks (Spotlight, shelf order) are the same for everyone and change each day. Nothing is stored.
- Plays through Jellyfin's own player, so the queue, casting and lock screen work. DJ Mode is the exception: it needs its own player to blend songs, so it can't cast and isn't in play history. No play history is used.

**Seasonal tiles**

- In season, the collection's tile leads My Media (its Thumb image is the tile). Out of season it's gone.
- Playlists in a season's collection are public in season and private out of it.
- The task Dashboard -> Scheduled Tasks -> Jellyfin-Tuned -> **Seasons and library tiles** runs daily at 04:10. Run it by hand after changing dates.

**Top bar and side menu**

- Tuner measures what fits. In order, it moves libraries into **More**, switches its own links to icons, then tucks Jellyfin's links and shrinks the logo.
- On a crowded phone bar its icons hide one at a time, Request last.
- The side menu always has every entry in Libraries: TV after Music, Request at the end.

**Get apps**

- The device comes from the browser's user agent: Android, iPhone and iPad (an iPad that asks for desktop sites is spotted by its touch screen), Windows, Mac, Linux, TV. Every other device's apps sit under **Other devices**, since the guess is sometimes wrong.
- A GitHub project's file is picked by name: the Windows installer over a portable zip, a Linux AppImage over a .deb, an Android .apk. The release list is fetched by the server, cached 6 hours (GitHub allows 60 lookups an hour without a key), and kept if GitHub is down. With no matching file, the link goes to the newest release's page.
- Inside Jellyfin Desktop and the phone app, links go to the system browser (`NativeShell.openUrl`), where downloads and stores work. Those apps also get **You're using this**, and the old Jellyfin Media Player gets **Replaces the app you're using** on Jellyfin Desktop.

**SyncPlay chat**

- Only members of a group can read or write its chat; the server checks with Jellyfin's SyncPlay on every request. Jellyfin tracks members by user, not device, so the chat shows in all of a member's open Jellyfin windows.
- Messages are kept in memory only (the last 200 per group) and are gone as soon as the group ends, or when Jellyfin restarts. Nothing is written to disk.
- **–** shrinks it to the bubble; **×** hides it until you join another group (a chat button in the top bar brings it back). Enter sends.
- The group button and **Back to the group's video** open Jellyfin's SyncPlay menu (Resume playback, Settings, Leave) over the chat. Esc or its added **Close** row closes it, from the top bar too.
- The column needs a window at least 760 px wide; narrower windows and phones get a floating chat instead.
- While you're in a group, Enter can't reload the page (a reload would end your SyncPlay session).

**Shared videos**

- Links the server accepts: YouTube (`watch?v=`, `youtu.be/`, `/live/`, `/shorts/`, with `t=` for a start time) and Twitch (a channel, or `/videos/<number>`). Anything else is refused, and the page only ever gets a checked video id or channel name.
- A Jellyfin video playing underneath is paused (through SyncPlay, so for everyone).
- **Hide**, Esc, or going anywhere else in Jellyfin hides it on your screen only; **Back to the shared video** in the chat returns. **Stop for everyone** ends it.
- YouTube is checked once a second and corrected when more than 2 seconds off. Ads only one person sees put them behind until they end.
- A browser that won't start a video with sound (every iPhone) starts it muted, with a **Tap for sound** button. If even a muted start is refused, a **Click to join the video** button appears.
- **Open on YouTube** (or Twitch) opens the video on its own site at the group's spot, for when it won't play inside Jellyfin. YouTube errors say what went wrong: error 152/153 means the app didn't send the page's address, which YouTube has required since July 2025. Browsers send it; Jellyfin Desktop 2.0 may not, so use a browser there.
- A shared video that fails on someone's screen is written to Jellyfin's log as one warning line (`Tuner watch together: ...`) with the user, app, device, YouTube error code and browser, at most 20 per user per 10 minutes.
- Twitch only plays when Jellyfin is opened over https (Twitch's rule for embedding).
- Uses YouTube's privacy-enhanced player (youtube-nocookie.com).

**For other clients:** `GET /Tuner/sections` (signed in) returns the Classics library names, so a TV app can match them.

## How it works

```
jellyfin-web --(script added to index.html)--> tuner.js + tuner.css
     |  signed-in session
     v
/Tuner/radio, /Tuner/tv, /Tuner/jamendo/*, /Tuner/sections,
/Tuner/apps, /Tuner/party (SyncPlay chat and shared video),
/Tuner/books (search, book pages, Get it)                     [sign-in]
/Tuner/radio/{n}/stream, .../logo?t=<ticket>                  [ticket]
     +--> station list and streams (relayed), Dispatcharr, HDHomeRun, Jamendo,
          GitHub releases (Get apps), Hardcover and Bookshelf (Books),
          YouTube and Twitch players (shared videos, in the browser)
```

- **Script injected as the page is served,** not edited on disk (read-only in Docker, wiped by updates). On any error the original page is served.
- **Radio is relayed by the server** so https pages can play http streams and read song titles. Only your own stations, so it's not an open proxy.
- **Tickets, not tokens, in URLs:** audio and image tags can't send headers. 12-hour tickets, signed with a key that changes each restart.
- **Free channels play straight from their source** (faster than Live TV), relayed only when a source refuses web pages.
- **Relays only reach the public internet, and only pass on media.** Station and channel streams can't be pointed (by a playlist or a redirect) at a home or cluster address. Whatever an upstream claims, a relayed stream goes out as audio or video and a logo as a picture (never SVG), marked so browsers never treat it as a page. Playlists are capped at 1 MB and 15 seconds.
- **Keep has limits:** 25 tracks per person per day, 50 MB per file, and none while the library's disk has under 5 GB free.
- **Antenna channels are converted on the server** (MPEG-TS) and shared by everyone on the same channel. About one CPU core each; stops after the last viewer.
- **Books searches Hardcover, not Bookshelf:** Bookshelf fetches every result's details before answering (30-65 s a search); Hardcover answers in under a second. Bookshelf only gets the book you pick, by its Hardcover id (the two use the same ids). Searches, pages and shelves are cached and shared, since Hardcover allows about 60 calls a minute.
- **Music plays through the browser's own session** ("play these", like casting from a phone), since jellyfin-web doesn't expose its player.

## Build and release

```bash
./build.sh
```

Builds `dist/Jellyfin.Plugin.Tuner.dll` in the .NET 10 SDK container (Docker only). `BUILD_HOST=user@host ./build.sh` builds over SSH.

To release: bump `<AssemblyVersion>` in the `.csproj` (browsers only fetch the new script after a bump), then `./release.sh "what changed"`.

**Testing a script change without installing:** in a tab at `/web/manifest.json`, fetch `/web/index.html`, `/Tuner/client.js` and `/Tuner/client.css`, apply your edits, point the tags at `blob:` URLs, `history.replaceState(null, '', '/web/#/home')`, then `document.write` the page. No `<base>` tag. Close it after Surf TV (it tunes a channel).

## License

MIT, see [LICENSE](LICENSE). hls.js (Surf TV) is Apache 2.0: `Jellyfin.Plugin.Tuner/Web/hls.LICENSE`.
