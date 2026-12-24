using System.Reflection;
using Jellyfin.Plugin.Tuner.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.Tuner.Api;

/// <summary>
/// HTTP surface for the injected client.
///
/// Auth model: JSON endpoints use Jellyfin's normal [Authorize] (the page calls them
/// through ApiClient, which sends the user's token). Media endpoints (stream, logo)
/// are hit by &lt;audio&gt;/&lt;img&gt; tags that can't send headers, so they take a
/// signed ticket from <see cref="StreamTickets"/> and only ever relay URLs that are in
/// the server's own station list, so this is not an open proxy.
/// </summary>
[ApiController]
[Route("Tuner")]
public class TunerController : ControllerBase
{
    private readonly RadioCatalog _radio;
    private readonly IcyMetadata _icy;
    private readonly JamendoService _jamendo;
    private readonly StreamTickets _tickets;
    private readonly TvService _tv;
    private readonly HlsRelay _relay;
    private readonly AntennaService _antenna;
    private readonly ChannelService _channels;
    private readonly SeasonService _seasons;
    private readonly AppsService _apps;
    private readonly IHttpClientFactory _http;
    private readonly ILogger<TunerController> _logger;

    public TunerController(RadioCatalog radio, IcyMetadata icy, JamendoService jamendo, StreamTickets tickets, TvService tv, HlsRelay relay, AntennaService antenna, ChannelService channels, SeasonService seasons, AppsService apps, IHttpClientFactory http, ILogger<TunerController> logger)
    {
        _radio = radio;
        _icy = icy;
        _jamendo = jamendo;
        _tickets = tickets;
        _tv = tv;
        _relay = relay;
        _antenna = antenna;
        _channels = channels;
        _seasons = seasons;
        _apps = apps;
        _http = http;
        _logger = logger;
    }

    // ---- Client assets (anonymous: the login page loads index.html too) ----

    [HttpGet("client.js")]
    [AllowAnonymous]
    public IActionResult ClientScript() => Embedded("Tuner.Web.tuner.js", "application/javascript");

    [HttpGet("homerows.js")]
    [AllowAnonymous]
    public IActionResult HomeRowsScript() => Embedded("Tuner.Web.homerows.js", "application/javascript");

    [HttpGet("music.js")]
    [AllowAnonymous]
    public IActionResult MusicScript() => Embedded("Tuner.Web.music.js", "application/javascript");

    [HttpGet("books.js")]
    [AllowAnonymous]
    public IActionResult BooksScript() => Embedded("Tuner.Web.books.js", "application/javascript");

    [HttpGet("party.js")]
    [AllowAnonymous]
    public IActionResult PartyScript() => Embedded("Tuner.Web.party.js", "application/javascript");

    [HttpGet("smooth.js")]
    [AllowAnonymous]
    public IActionResult SmoothScript() => Embedded("Tuner.Web.smooth.js", "application/javascript");

    [HttpGet("upnext.js")]
    [AllowAnonymous]
    public IActionResult UpNextScript() => Embedded("Tuner.Web.upnext.js", "application/javascript");

    [HttpGet("client.css")]
    [AllowAnonymous]
    public IActionResult ClientStyle() => Embedded("Tuner.Web.tuner.css", "text/css");

    // hls.js 1.7.3 (Apache-2.0, vendored and checked against npm's integrity hash).
    // Loaded only when the TV page opens, so radio-only use never pays for 600 KB.
    [HttpGet("hls.js")]
    [AllowAnonymous]
    public IActionResult HlsScript() => Embedded("Tuner.Web.hls.min.js", "application/javascript");

    // ---- TV ----

    [HttpGet("tv")]
    [Authorize]
    public async Task<ActionResult> Tv(CancellationToken ct)
    {
        var library = _channels.Lineup();
        if (!_tv.Enabled && !_antenna.Enabled && library.Count == 0)
        {
            return Ok(new { enabled = false });
        }

        var ticket = _tickets.Issue();
        var channels = new List<object>();

        // Channels made from playlists: single digits, below the antenna's.
        foreach (var c in library)
        {
            channels.Add(new
            {
                number = c.Number.ToString(System.Globalization.CultureInfo.InvariantCulture),
                name = c.Name,
                group = _channels.Group,
                kind = "library",
                hasLogo = _channels.HasLogo(c.Number),
                logo = $"Tuner/tv/library/{c.Number}/logo",
                url = $"Tuner/tv/library/{c.Number}/index.m3u8",
            });
        }

        // Then the antenna: real channel numbers (4.1 ... 59.3) sort ahead of the 101+ blocks.
        if (_antenna.Enabled)
        {
            foreach (var c in await _antenna.GetLineupAsync(ct).ConfigureAwait(false))
            {
                channels.Add(new
                {
                    number = c.Number,
                    name = c.Name,
                    group = "Antenna",
                    kind = "antenna",
                    hasLogo = true,
                    logo = $"Tuner/tv/antenna/{c.Number}/logo",
                    url = $"Tuner/tv/antenna/{c.Number}/index.m3u8",
                });
            }
        }

        if (_tv.Enabled)
        {
            try
            {
                foreach (var c in await _tv.GetLineupAsync(ct).ConfigureAwait(false))
                {
                    channels.Add(new
                    {
                        number = c.Number.ToString(System.Globalization.CultureInfo.InvariantCulture),
                        name = c.Name,
                        group = c.Group,
                        kind = "free",
                        hasLogo = c.LogoId != null,
                        logo = $"Tuner/tv/{c.Number}/logo",
                        url = c.StreamUrl,
                        // Fallback for CDNs that refuse cross-origin requests; see HlsRelay.
                        relay = "Tuner/tv/" + _relay.RelayPath(c.StreamUrl),
                    });
                }
            }
            catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or System.Text.Json.JsonException)
            {
                // Dispatcharr down: the antenna still works on its own.
                _logger.LogWarning("Tuner: free channels unavailable: {Message}", ex.Message);
            }
        }

        return Ok(new { enabled = true, ticket, channels });
    }

    [HttpGet("tv/guide")]
    [Authorize]
    public async Task<ActionResult> TvGuide(CancellationToken ct)
    {
        var result = new Dictionary<string, object>();
        static object Entry((TvProgram? Now, TvProgram? Next) v) => new
        {
            now = v.Now is { } n ? new { title = n.Title, start = n.Start, end = n.End } : null,
            next = v.Next is { } x ? new { title = x.Title, start = x.Start, end = x.End } : null,
        };

        if (_tv.Enabled)
        {
            foreach (var kv in await _tv.GetNowNextAsync(ct).ConfigureAwait(false))
            {
                result[kv.Key.ToString(System.Globalization.CultureInfo.InvariantCulture)] = Entry(kv.Value);
            }
        }

        if (_antenna.Enabled)
        {
            foreach (var kv in await _antenna.GetNowNextAsync(ct).ConfigureAwait(false))
            {
                result[kv.Key] = Entry(kv.Value);
            }
        }

        foreach (var c in _channels.Lineup())
        {
            result[c.Number.ToString(System.Globalization.CultureInfo.InvariantCulture)] = Entry(_channels.NowNext(c));
        }

        return Ok(result);
    }

    // ---- Channels made from playlists (see ChannelService) ----

    [HttpGet("tv/library/{number:int}/schedule")]
    [Authorize]
    public ActionResult LibrarySchedule(int number)
    {
        var ch = _channels.Lineup().FirstOrDefault(c => c.Number == number);
        return ch is null ? NotFound() : Ok(_channels.Upcoming(ch).Select(s => new { title = s.Title, start = s.Start, end = s.End }));
    }

    [HttpGet("tv/library/{number:int}/index.m3u8")]
    [AllowAnonymous]
    public async Task<ActionResult> LibraryPlaylist(int number, [FromQuery] string? t, CancellationToken ct)
    {
        if (!_tickets.IsValid(t))
        {
            return Forbid();
        }

        var playlist = await _channels.GetPlaylistAsync(number, t!, ct).ConfigureAwait(false);
        Response.Headers.CacheControl = "no-store";
        return playlist is null ? StatusCode(StatusCodes.Status503ServiceUnavailable) : Content(playlist, "application/vnd.apple.mpegurl");
    }

    [HttpGet("tv/library/{number:int}/{segment}")]
    [AllowAnonymous]
    public ActionResult LibrarySegment(int number, string segment, [FromQuery] string? t)
    {
        if (!_tickets.IsValid(t))
        {
            return Forbid();
        }

        var path = _channels.SegmentPath(number, segment);
        if (path is null)
        {
            return NotFound();
        }

        Response.Headers.CacheControl = "no-store";
        return PhysicalFile(path, "video/mp2t");
    }

    [HttpGet("tv/library/{number:int}/logo")]
    [AllowAnonymous]
    public ActionResult LibraryLogo(int number, [FromQuery] string? t)
    {
        if (!_tickets.IsValid(t))
        {
            return Forbid();
        }

        var path = _channels.LogoPath(number);
        if (path is null)
        {
            return NotFound();
        }

        Response.Headers.CacheControl = "private, max-age=3600";
        return PhysicalFile(path, MediaBrowser.Model.Net.MimeTypes.GetMimeType(path));
    }

    // ---- Antenna (HDHomeRun via a per-channel live transcode; see AntennaService) ----

    [HttpGet("tv/antenna/{number}/index.m3u8")]
    [AllowAnonymous]
    public async Task<ActionResult> AntennaPlaylist(string number, [FromQuery] string? t, CancellationToken ct)
    {
        if (!_tickets.IsValid(t) || !AntennaService.IsChannelNumber(number))
        {
            return Forbid();
        }

        var (result, playlist) = await _antenna.GetPlaylistAsync(number, t!, ct).ConfigureAwait(false);
        Response.Headers.CacheControl = "no-store";
        return result switch
        {
            AntennaService.PlaylistResult.Ok => Content(playlist!, "application/vnd.apple.mpegurl"),
            AntennaService.PlaylistResult.UnknownChannel => NotFound(),
            // The client tells "both tuners busy" apart from "this channel won't start".
            AntennaService.PlaylistResult.TunersBusy => StatusCode(StatusCodes.Status429TooManyRequests),
            _ => StatusCode(StatusCodes.Status503ServiceUnavailable),
        };
    }

    [HttpGet("tv/antenna/{number}/{segment}")]
    [AllowAnonymous]
    public ActionResult AntennaSegment(string number, string segment, [FromQuery] string? t)
    {
        if (!_tickets.IsValid(t) || !AntennaService.IsChannelNumber(number))
        {
            return Forbid();
        }

        var path = _antenna.SegmentPath(number, segment, t!);
        if (path is null)
        {
            return NotFound();
        }

        Response.Headers.CacheControl = "no-store";
        return PhysicalFile(path, "video/mp2t");
    }

    [HttpGet("tv/antenna/live")]
    [AllowAnonymous]
    public ActionResult AntennaLive([FromQuery] string? t)
    {
        if (!_tickets.IsValid(t))
        {
            return Forbid();
        }

        var (tuners, live) = _antenna.LiveChannels();
        Response.Headers.CacheControl = "no-store";
        return Ok(new { tuners, live });
    }

    [HttpPost("tv/antenna/{number}/release")]
    [AllowAnonymous]
    public ActionResult AntennaRelease(string number, [FromQuery] string? t)
    {
        if (!_tickets.IsValid(t) || !AntennaService.IsChannelNumber(number))
        {
            return Forbid();
        }

        _antenna.Release(number, t!);
        return NoContent();
    }

    [HttpGet("tv/antenna/{number}/logo")]
    [AllowAnonymous]
    public async Task<ActionResult> AntennaLogo(string number, [FromQuery] string? t, CancellationToken ct)
    {
        if (!_tickets.IsValid(t) || !AntennaService.IsChannelNumber(number))
        {
            return Forbid();
        }

        return Logo(await _antenna.GetLogoAsync(number, ct).ConfigureAwait(false));
    }

    [HttpGet("tv/{number:int}/logo")]
    [AllowAnonymous]
    public async Task<ActionResult> TvLogo(int number, [FromQuery] string? t, CancellationToken ct)
    {
        if (!_tickets.IsValid(t))
        {
            return Forbid();
        }

        return Logo(await _tv.GetLogoAsync(number, ct).ConfigureAwait(false));
    }

    [HttpGet("tv/hls")]
    [AllowAnonymous]
    public async Task TvHls([FromQuery] string? u, [FromQuery] string? s, [FromQuery] string? t, CancellationToken ct)
    {
        if (!_tickets.IsValid(t) || string.IsNullOrEmpty(u))
        {
            Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }

        try
        {
            await _relay.RelayAsync(HttpContext, u, s, t!, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Viewer changed channel mid-segment.
        }
        catch (HttpRequestException ex)
        {
            _logger.LogInformation("Tuner: HLS relay fetch failed: {Message}", ex.Message);
            if (!Response.HasStarted)
            {
                Response.StatusCode = StatusCodes.Status502BadGateway;
            }
        }
    }

    // ---- Seasons ----

    /// <summary>
    /// Collections that are in season today, for the extra My Media tiles. Empty most of the
    /// year. Ids only: the client fetches the picture through Jellyfin's own image endpoint.
    /// </summary>
    [HttpGet("seasons")]
    [Authorize]
    public ActionResult Seasons()
    {
        return Ok(_seasons.ActiveTiles().Select(t => new { id = t.Id.ToString("N"), name = t.Name, imageType = t.ImageType, imageTag = t.ImageTag }));
    }

    /// <summary>
    /// Which libraries the TV and Movies sections take in as their "Classics" tab (names, as
    /// in the settings; empty when that section is off). For other clients of the same server,
    /// such as a TV app, so the names live only in these settings. Added 1.0.4.0: Fretzflix TV
    /// had its own copy, and renaming a library would have broken one of them silently.
    /// </summary>
    [HttpGet("sections")]
    [Authorize]
    public ActionResult Sections()
    {
        var c = Plugin.Instance?.Configuration;
        return Ok(new
        {
            tvClassics = c is { TvSection: true } ? (c.TvClassicsLibrary ?? string.Empty).Trim() : string.Empty,
            moviesClassics = c is { MoviesSection: true } ? (c.MoviesClassicsLibrary ?? string.Empty).Trim() : string.Empty,
        });
    }

    /// <summary>
    /// The Get apps page's list (profile menu -> Get apps): each app with its link and, for a
    /// GitHub project, the newest file per device with its version. Off: {enabled: false}.
    /// </summary>
    [HttpGet("apps")]
    [Authorize]
    public async Task<ActionResult> Apps(CancellationToken ct)
    {
        var c = Plugin.Instance?.Configuration;
        if (c is not { GetApps: true })
        {
            return Ok(new { enabled = false });
        }

        var apps = await _apps.ResolveAsync(c.Apps ?? Array.Empty<Configuration.AppLink>(), ct).ConfigureAwait(false);
        return Ok(new
        {
            enabled = true,
            apps = apps.Select(a => new
            {
                name = a.Name,
                note = a.Note,
                devices = a.Devices,
                webApp = a.WebApp,
                url = a.Url,
                steps = a.Steps,
                links = a.Links.ToDictionary(l => l.Key, l => new { url = l.Value.Url, version = l.Value.Version, test = l.Value.Test, file = l.Value.File }),
            }),
        });
    }

    // ---- Radio ----

    [HttpGet("radio")]
    [Authorize]
    public async Task<ActionResult> Radio(CancellationToken ct)
    {
        var genres = await _radio.GetGenresAsync(ct).ConfigureAwait(false);
        return Ok(new
        {
            ticket = _tickets.Issue(),
            genres = genres.Select(g => new
            {
                name = g.Name,
                color = g.Color,
                stations = g.Stations.Select(s => new { number = s.Number, name = s.Name, hasLogo = s.LogoUrl != null }),
            }),
            jamendo = _jamendo.GetStations().Select(j => new { name = j.Name, color = j.Color }),
        });
    }

    [HttpGet("radio/{number:int}/nowplaying")]
    [Authorize]
    public async Task<ActionResult> NowPlaying(int number, CancellationToken ct)
    {
        var st = await _radio.FindAsync(number, ct).ConfigureAwait(false);
        if (st is null)
        {
            return NotFound();
        }

        return Ok(new { title = await _icy.GetTitleAsync(st.Url, ct).ConfigureAwait(false) });
    }

    [HttpGet("radio/{number:int}/logo")]
    [AllowAnonymous]
    public async Task<ActionResult> RadioLogo(int number, [FromQuery] string? t, CancellationToken ct)
    {
        if (!_tickets.IsValid(t))
        {
            return Forbid();
        }

        return Logo(await _radio.GetLogoAsync(number, ct).ConfigureAwait(false));
    }

    /// <summary>
    /// Relays a station's stream. WHY relay at all: many stations are plain http, which
    /// an https page (Jellyfin through a reverse proxy, or the phone app off the LAN)
    /// refuses to play, and some send no CORS headers. Bandwidth is trivial (radio is
    /// 128-320 kbps). The relay ends when the listener disconnects.
    /// </summary>
    [HttpGet("radio/{number:int}/stream")]
    [AllowAnonymous]
    public async Task Stream(int number, [FromQuery] string? t, CancellationToken ct)
    {
        if (!_tickets.IsValid(t))
        {
            Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }

        var st = await _radio.FindAsync(number, ct).ConfigureAwait(false);
        if (st is null)
        {
            Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, st.Url);
            using var resp = await _http.CreateClient(PluginServiceRegistrator.StreamClient)
                .SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                Response.StatusCode = StatusCodes.Status502BadGateway;
                return;
            }

            Response.ContentType = NetGuard.AudioType(resp.Content.Headers.ContentType?.ToString());
            Response.Headers.CacheControl = "no-store";
            NetGuard.LockDown(Response);
            await using var src = await resp.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
            await src.CopyToAsync(Response.Body, 16 * 1024, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Listener tuned away or closed the tab: the normal way a relay ends.
        }
        catch (HttpRequestException ex)
        {
            _logger.LogInformation("Tuner: station {Number} unreachable: {Message}", number, ex.Message);
            if (!Response.HasStarted)
            {
                Response.StatusCode = StatusCodes.Status502BadGateway;
            }
        }
    }

    // ---- Jamendo ----

    [HttpGet("jamendo/{station}/tracks")]
    [Authorize]
    public async Task<ActionResult> JamendoTracks(string station, [FromQuery] int count = 20, CancellationToken ct = default)
    {
        // Jellyfin's serializer keeps C# PascalCase names; the client uses camelCase,
        // so shape the response explicitly rather than depend on serializer settings.
        var tracks = await _jamendo.GetBatchAsync(station, count, ct).ConfigureAwait(false);
        return Ok(tracks.Select(t => new
        {
            id = t.Id, name = t.Name, artist = t.Artist, album = t.Album, image = t.Image, duration = t.Duration,
            audio = t.Audio, downloadable = t.Downloadable, license = t.License, shareUrl = t.ShareUrl,
        }));
    }

    [HttpPost("jamendo/keep/{trackId}")]
    [Authorize]
    public async Task<ActionResult> JamendoKeep(string trackId, CancellationToken ct)
    {
        try
        {
            // Jellyfin puts the signed-in user's id in this claim; the daily Keep limit counts per person.
            var user = User.FindFirst("Jellyfin-UserId")?.Value ?? User.Identity?.Name ?? "unknown";
            var (ok, message) = await _jamendo.KeepAsync(trackId, user, ct).ConfigureAwait(false);
            return ok ? Ok(new { message }) : BadRequest(new { message });
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "Tuner: keep failed for Jamendo track {Track}", trackId);
            return StatusCode(StatusCodes.Status502BadGateway, new { message = "Couldn't save that track" });
        }
    }

    // ---- Song requests (Music page: "Don't see a song? Request it") ----

    // Only links to a song, album, artist or playlist on these get through: anything else is
    // turned away before Discord sees it, so the channel can't be used to post arbitrary links.
    private static readonly HashSet<string> SpotifyHosts = new(StringComparer.OrdinalIgnoreCase) { "open.spotify.com", "play.spotify.com" };
    private static readonly HashSet<string> YouTubeHosts = new(StringComparer.OrdinalIgnoreCase) { "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be" };
    private static readonly System.Text.RegularExpressions.Regex IdRx = new("^[A-Za-z0-9_-]{6,64}$");
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, List<DateTime>> RequestTimes = new();
    private const int RequestsPerHour = 10;

    public sealed class UserListReport
    {
        public string? Kind { get; set; }

        public string? Details { get; set; }

        public int Status { get; set; }

        public string? ContentType { get; set; }

        public int Length { get; set; }

        public string? Sample { get; set; }

        public string? Agent { get; set; }
    }

    /// <summary>
    /// tuner.js caught a GET /Users reply that wasn't a list (which crashes Jellyfin's
    /// Watch party menu) and swapped in an empty one; this records what really arrived.
    /// </summary>
    [HttpPost("diag/userlist")]
    [Authorize]
    public ActionResult UserListDiag([FromBody] UserListReport body)
    {
        static string Clip(string? s, int max) => (s ?? string.Empty).Length > max ? s![..max] : s ?? string.Empty;
        _logger.LogWarning(
            "Tuner diag [{Kind}] from {User}: HTTP {Status}, {Type}, {Length} chars. Text: {Sample} | {Details} | Browser: {Agent}",
            Clip(body?.Kind, 20),
            User.Identity?.Name ?? "unknown",
            body?.Status,
            Clip(body?.ContentType, 100),
            body?.Length,
            Clip(body?.Sample, 300).ReplaceLineEndings(" "),
            Clip(body?.Details, 400).ReplaceLineEndings(" "),
            Clip(body?.Agent, 200));
        return NoContent();
    }

    public sealed class SongRequestBody
    {
        public string? Url { get; set; }
    }

    [HttpPost("music/request")]
    [Authorize]
    public async Task<ActionResult> SongRequest([FromBody] SongRequestBody body, CancellationToken ct)
    {
        var hook = Plugin.Instance?.Configuration.SongRequestWebhook?.Trim() ?? string.Empty;
        if (!Uri.TryCreate(hook, UriKind.Absolute, out var hookUri) || hookUri.Scheme != Uri.UriSchemeHttps
            || !(hookUri.Host.Equals("discord.com", StringComparison.OrdinalIgnoreCase) || hookUri.Host.Equals("discordapp.com", StringComparison.OrdinalIgnoreCase))
            || !hookUri.AbsolutePath.StartsWith("/api/webhooks/", StringComparison.Ordinal))
        {
            return NotFound(new { message = "Song requests aren't set up on this server." });
        }

        var link = ParseRequestLink(body?.Url);
        if (link is null)
        {
            return BadRequest(new { message = "That isn't a Spotify or YouTube link to a song, album, artist or playlist." });
        }

        var userId = User.FindFirst("Jellyfin-UserId")?.Value ?? "unknown";
        var who = User.Identity?.Name ?? "Someone";
        var now = DateTime.UtcNow;
        var times = RequestTimes.GetOrAdd(userId, _ => new List<DateTime>());
        lock (times)
        {
            times.RemoveAll(t => now - t > TimeSpan.FromHours(1));
            if (times.Count >= RequestsPerHour)
            {
                return StatusCode(StatusCodes.Status429TooManyRequests, new { message = "That's a lot of requests for one hour. Try again later." });
            }

            times.Add(now);
        }

        // allowed_mentions empty: a username like "@everyone" can't ping the channel.
        var payload = System.Text.Json.JsonSerializer.Serialize(new
        {
            content = $"Song request from {who.Replace("`", "'", StringComparison.Ordinal)} ({link.Value.Kind}): {link.Value.Url}",
            allowed_mentions = new { parse = Array.Empty<string>() },
        });
        try
        {
            using var content = new StringContent(payload, System.Text.Encoding.UTF8, "application/json");
            using var resp = await _http.CreateClient(PluginServiceRegistrator.ApiClient).PostAsync(hookUri, content, ct).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                _logger.LogWarning("Tuner: Discord refused a song request ({Status})", (int)resp.StatusCode);
                return StatusCode(StatusCodes.Status502BadGateway, new { message = "Couldn't send the request. Try again in a bit." });
            }
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException)
        {
            _logger.LogWarning(ex, "Tuner: song request didn't reach Discord");
            return StatusCode(StatusCodes.Status502BadGateway, new { message = "Couldn't send the request. Try again in a bit." });
        }

        return Ok(new { message = "Requested. Thanks!", url = link.Value.Url, kind = link.Value.Kind });
    }

    // A pasted link, tidied to its plain form (tracking parameters like ?si= dropped), or null.
    internal static (string Url, string Kind)? ParseRequestLink(string? raw)
    {
        raw = raw?.Trim();
        if (string.IsNullOrEmpty(raw) || raw.Length > 500)
        {
            return null;
        }

        if (!raw.Contains("://", StringComparison.Ordinal))
        {
            raw = "https://" + raw;
        }

        if (!Uri.TryCreate(raw, UriKind.Absolute, out var u) || (u.Scheme != Uri.UriSchemeHttps && u.Scheme != Uri.UriSchemeHttp))
        {
            return null;
        }

        var parts = u.AbsolutePath.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (SpotifyHosts.Contains(u.Host))
        {
            // open.spotify.com/track/ID, also /intl-xx/track/ID
            var i = parts.Length > 0 && parts[0].StartsWith("intl-", StringComparison.OrdinalIgnoreCase) ? 1 : 0;
            if (parts.Length >= i + 2 && parts[i] is "track" or "album" or "artist" or "playlist" && IdRx.IsMatch(parts[i + 1]))
            {
                var kind = parts[i] == "track" ? "song" : parts[i];
                return ($"https://open.spotify.com/{parts[i]}/{parts[i + 1]}", "Spotify " + kind);
            }

            return null;
        }

        if (YouTubeHosts.Contains(u.Host))
        {
            var q = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(u.Query);
            string? video = null;
            if (u.Host.Equals("youtu.be", StringComparison.OrdinalIgnoreCase) && parts.Length >= 1)
            {
                video = parts[0];
            }
            else if (parts.Length >= 2 && parts[0] is "shorts" or "live")
            {
                video = parts[1];
            }
            else if (parts.Length >= 1 && parts[0] == "watch" && q.TryGetValue("v", out var v))
            {
                video = v.ToString();
            }

            if (video is not null && IdRx.IsMatch(video))
            {
                return ($"https://www.youtube.com/watch?v={video}", "YouTube video");
            }

            if (parts.Length >= 1 && parts[0] is "playlist" or "watch" && q.TryGetValue("list", out var list) && IdRx.IsMatch(list.ToString()))
            {
                return ($"https://www.youtube.com/playlist?list={list}", "YouTube playlist");
            }

            if (parts.Length >= 2 && parts[0] == "channel" && IdRx.IsMatch(parts[1]))
            {
                return ($"https://www.youtube.com/channel/{parts[1]}", "YouTube channel");
            }

            return null;
        }

        return null;
    }

    // A station or channel picture (LogoCache): a day in the browser, they rarely change.
    private ActionResult Logo((byte[] Bytes, string Type)? logo)
    {
        if (logo is null)
        {
            return NotFound();
        }

        Response.Headers.CacheControl = "private, max-age=86400";
        NetGuard.LockDown(Response);
        return File(logo.Value.Bytes, logo.Value.Type);
    }

    private IActionResult Embedded(string name, string type)
    {
        var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
        if (stream is null)
        {
            return NotFound();
        }

        // The injected URL carries ?v=<plugin version>, so long caching is safe.
        Response.Headers.CacheControl = "public, max-age=604800";
        return File(stream, type + "; charset=utf-8");
    }
}
