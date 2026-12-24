using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Jellyfin.Data.Enums;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Controller.Playlists;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.Tuner.Services;

/// <summary>A channel made from a playlist. From/To are month*100+day, or 0 for all year.</summary>
public sealed record LibraryChannel(int Number, string Name, string Playlist, int From, int To);

/// <summary>One show in a channel's schedule. After it comes the "Up next" card, then the next slot.</summary>
public sealed record ChannelSlot(Guid ItemId, string Title, DateTimeOffset Start, DateTimeOffset End);

/// <summary>
/// Always-on TV channels made from the server's own movies and shows, for Surf TV.
///
/// A channel is an ordinary Jellyfin playlist plus a number: whatever is in the playlist
/// is on the channel, in a shuffled order that never stops. Everyone who tunes in sees the
/// same thing at the same moment, the way broadcast TV works.
///
/// WHY a schedule instead of a stream that runs all day: the schedule is only a list of
/// times, so a channel nobody watches costs nothing. Tuning in starts ffmpeg at the point
/// the schedule says is on now; it stops shortly after the last viewer leaves.
///
/// WHY the schedule is saved to disk: a Jellyfin restart must not reshuffle what the guide
/// already promised. Editing the playlist keeps the current show and the one after it.
///
/// How shows are joined: each show (and each card) is its own ffmpeg run that appends to
/// one rolling HLS playlist, with a discontinuity mark where they meet, so files with
/// different sizes, codecs and frame rates can follow each other. Measured 2026-12-24 on
/// the i7-8700B's GPU (VA-API): first segment 0.2-0.9 s after starting.
/// </summary>
public sealed partial class ChannelService : IDisposable
{
    private static readonly TimeSpan Horizon = TimeSpan.FromHours(24);
    private static readonly TimeSpan PoolTtl = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan IdleStop = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan CardLength = TimeSpan.FromSeconds(12);

    // How far ahead of the clock ffmpeg may write. Players sit about three 2 s segments
    // behind the newest one, so this is what they have to play from the moment they join.
    private const double LeadSeconds = 12;
    private const int MaxLive = 4;
    private const string GpuDevice = "/dev/dri/renderD128";
    private const string Font = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";

    private readonly ILibraryManager _library;
    private readonly IServerConfigurationManager _config;
    private readonly IMediaEncoder _encoder;
    private readonly ILogger<ChannelService> _logger;
    private readonly string _root = Path.Combine(Path.GetTempPath(), "tuner-channels");
    private readonly object _scheduleLock = new();
    private readonly object _lock = new();
    private readonly Dictionary<int, Schedule> _schedules = new();
    private readonly Dictionary<int, Session> _sessions = new();
    private readonly Timer _reaper;
    private volatile bool _gpuFailed;

    public ChannelService(ILibraryManager library, IServerConfigurationManager config, IMediaEncoder encoder, ILogger<ChannelService> logger)
    {
        _library = library;
        _config = config;
        _encoder = encoder;
        _logger = logger;
        TryDelete(_root);   // leftovers if the process was killed mid-stream
        _reaper = new Timer(_ => Reap(), null, TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(5));
    }

    /// <summary>The server's own name heads the group in Surf ("Fretzflix").</summary>
    public string Group => _config.Configuration.ServerName is { Length: > 0 } n ? n : "Library";

    // ---------------- channels ----------------

    /// <summary>
    /// Channels in season today with something to play. The setting is
    /// "number=name|playlist|MM-DD..MM-DD" separated by semicolons; the playlist defaults to
    /// the channel's name and the dates to all year.
    /// </summary>
    public IReadOnlyList<LibraryChannel> Lineup()
    {
        var today = (DateTime.Now.Month * 100) + DateTime.Now.Day;
        return Parse(Plugin.Instance?.Configuration.LibraryChannels)
            .Where(c => c.From == 0 || (c.From <= c.To ? today >= c.From && today <= c.To : today >= c.From || today <= c.To))
            .Where(c => Upcoming(c).Count > 0)
            .ToList();
    }

    public static IReadOnlyList<LibraryChannel> Parse(string? setting)
    {
        var list = new List<LibraryChannel>();
        foreach (var part in (setting ?? string.Empty).Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var m = SettingRegex().Match(part);
            if (!m.Success || !int.TryParse(m.Groups["n"].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var number) || list.Any(c => c.Number == number))
            {
                continue;
            }

            var name = m.Groups["name"].Value.Trim();
            var playlist = m.Groups["list"].Value.Trim();
            int Day(string g) => m.Groups[g].Success ? int.Parse(m.Groups[g].Value.Replace("-", string.Empty, StringComparison.Ordinal), CultureInfo.InvariantCulture) : 0;
            list.Add(new LibraryChannel(number, name, playlist.Length > 0 ? playlist : name, Day("from"), Day("to")));
        }

        return list.OrderBy(c => c.Number).ToList();
    }

    private Playlist? FindPlaylist(LibraryChannel ch)
        => _library.GetItemList(new InternalItemsQuery
        {
            IncludeItemTypes = [BaseItemKind.Playlist],
            Recursive = true,
            Name = ch.Playlist,
        }).OfType<Playlist>().FirstOrDefault(p => string.Equals(p.Name, ch.Playlist, StringComparison.OrdinalIgnoreCase));

    /// <summary>The playlist's own picture, used as the channel's logo.</summary>
    public string? LogoPath(int number)
    {
        var ch = Parse(Plugin.Instance?.Configuration.LibraryChannels).FirstOrDefault(c => c.Number == number);
        var path = ch is null ? null : FindPlaylist(ch)?.GetImagePath(ImageType.Primary, 0);
        return path is not null && File.Exists(path) ? path : null;
    }

    public bool HasLogo(int number) => LogoPath(number) is not null;

    // ---------------- schedule ----------------

    private sealed class Schedule
    {
        public string Signature { get; set; } = string.Empty;

        public List<ChannelSlot> Slots { get; set; } = new();

        [System.Text.Json.Serialization.JsonIgnore]
        public DateTime CheckedAt { get; set; } = DateTime.MinValue;

        [System.Text.Json.Serialization.JsonIgnore]
        public bool WarnedEmpty { get; set; }
    }

    public (TvProgram? Now, TvProgram? Next) NowNext(LibraryChannel ch)
    {
        // During a card the show that's about to start counts as "now".
        var p = Upcoming(ch).Take(2).Select(s => new TvProgram(s.Title, s.Start, s.End)).ToList();
        return (p.ElementAtOrDefault(0), p.ElementAtOrDefault(1));
    }

    /// <summary>The show on now (or about to start, during a card) and everything planned after it.</summary>
    public IReadOnlyList<ChannelSlot> Upcoming(LibraryChannel ch)
    {
        var now = DateTimeOffset.UtcNow;
        lock (_scheduleLock)
        {
            if (!_schedules.TryGetValue(ch.Number, out var s))
            {
                _schedules[ch.Number] = s = Load(ch.Number);
            }

            if (DateTime.UtcNow - s.CheckedAt > (s.WarnedEmpty ? TimeSpan.FromSeconds(5) : PoolTtl))
            {
                Refresh(ch, s, now);
                s.CheckedAt = DateTime.UtcNow;
            }

            return s.Slots.Where(x => x.End > now).ToList();
        }
    }

    private void Refresh(LibraryChannel ch, Schedule s, DateTimeOffset now)
    {
        var playlist = FindPlaylist(ch);
        var all = playlist?.GetManageableItems().Select(x => x.Item2).ToList() ?? new List<BaseItem>();
        var pool = all.Where(i => i is Video && !string.IsNullOrEmpty(i.Path) && i.RunTimeTicks > TimeSpan.TicksPerMinute)
            .DistinctBy(i => i.Id).ToList();
        if (pool.Count == 0 && !s.WarnedEmpty)
        {
            _logger.LogWarning("Tuner: channel {Number} is off: {Reason}", ch.Number, playlist is null
                ? $"no playlist named {ch.Playlist}" : $"nothing playable in {ch.Playlist} ({all.Count} items)");
        }

        s.WarnedEmpty = pool.Count == 0;
        var signature = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(
            string.Join(',', pool.Select(i => $"{i.Id:N}:{i.RunTimeTicks}").Order(StringComparer.Ordinal)))))[..16];
        var count = s.Slots.Count;
        s.Slots.RemoveAll(x => x.End < now - TimeSpan.FromHours(1));
        if (signature != s.Signature)
        {
            // Playlist edited: what's on and what the guide says is next stay as promised,
            // unless they were taken off the playlist.
            var keep = s.Slots.Where(x => x.End <= now).Concat(s.Slots.Where(x => x.End > now).Take(2)
                .TakeWhile(x => pool.Any(p => p.Id == x.ItemId))).ToList();
            s.Slots = keep;
            s.Signature = signature;
            count = -1;
        }

        if (pool.Count > 0)
        {
            var at = s.Slots.Count > 0 ? s.Slots[^1].End + CardLength : now;
            if (at < now)
            {
                at = now;
            }

            while (at < now + Horizon)
            {
                foreach (var item in Round(pool, s.Slots.Select(x => x.ItemId).ToList()))
                {
                    var end = at + TimeSpan.FromTicks(item.RunTimeTicks!.Value);
                    s.Slots.Add(new ChannelSlot(item.Id, Title(item), at, end));
                    at = end + CardLength;
                    count = -1;
                }
            }
        }

        if (count != s.Slots.Count)
        {
            Save(ch.Number, s);
        }
    }

    /// <summary>
    /// The whole playlist once, shuffled, with the long ones spread evenly between the
    /// short ones (otherwise chance puts three movies in a row and all the cartoons at
    /// 4 am). What played most recently goes last, so nothing repeats back to back.
    /// </summary>
    private static List<BaseItem> Round(List<BaseItem> pool, List<Guid> played)
    {
        List<BaseItem> Shuffled(IEnumerable<BaseItem> items)
        {
            var a = items.ToArray();
            Random.Shared.Shuffle(a);
            var recent = played.TakeLast(Math.Min(played.Count, pool.Count / 3)).ToList();
            return a.OrderBy(i => recent.Contains(i.Id) ? 1 : 0).ToList();
        }

        var isLong = (BaseItem i) => i.RunTimeTicks > TimeSpan.FromMinutes(65).Ticks;
        var movies = Shuffled(pool.Where(isLong));
        var shorts = Shuffled(pool.Where(i => !isLong(i)));
        // Each item gets a spot in [0,1) within its own kind; merging by spot interleaves them.
        return movies.Select((x, k) => (x, At: (k + 0.5) / movies.Count))
            .Concat(shorts.Select((x, k) => (x, At: (k + 0.5) / shorts.Count)))
            .OrderBy(p => p.At).Select(p => p.x).ToList();
    }

    private static string Title(BaseItem i)
        => i is Episode e && !string.IsNullOrEmpty(e.SeriesName) ? $"{e.SeriesName}: {e.Name}" : i.Name;

    private static string SchedulePath(int number)
        => Path.Combine(Plugin.Instance!.DataFolderPath, "channels", number.ToString(CultureInfo.InvariantCulture) + ".json");

    private Schedule Load(int number)
    {
        try
        {
            var path = SchedulePath(number);
            return File.Exists(path) ? JsonSerializer.Deserialize<Schedule>(File.ReadAllText(path)) ?? new Schedule() : new Schedule();
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "Tuner: channel {Number}'s schedule couldn't be read; making a new one", number);
            return new Schedule();
        }
    }

    private void Save(int number, Schedule s)
    {
        try
        {
            var path = SchedulePath(number);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path + ".tmp", JsonSerializer.Serialize(s));
            File.Move(path + ".tmp", path, true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "Tuner: channel {Number}'s schedule couldn't be saved", number);
        }
    }

    // ---------------- live sessions ----------------

    private sealed class Session
    {
        public required LibraryChannel Channel { get; init; }

        public required string Dir { get; init; }

        public CancellationTokenSource Cancel { get; } = new();

        public DateTime LastAccess { get; set; } = DateTime.UtcNow;

        public bool Stopped { get; set; }

        public string Index => Path.Combine(Dir, "index.m3u8");
    }

    /// <summary>
    /// The channel's live playlist, starting it if needed, with every segment URL carrying
    /// the viewer's ticket. Null if the channel doesn't exist or won't start.
    /// </summary>
    public async Task<string?> GetPlaylistAsync(int number, string ticket, CancellationToken ct)
    {
        Session? s;
        lock (_lock)
        {
            if (_sessions.TryGetValue(number, out s))
            {
                s.LastAccess = DateTime.UtcNow;
            }
        }

        if (s is null)
        {
            // Outside the lock: this reads the library.
            var ch = Lineup().FirstOrDefault(c => c.Number == number);
            if (ch is null)
            {
                return null;
            }

            lock (_lock)
            {
                if (!_sessions.TryGetValue(number, out s))
                {
                    if (_sessions.Count >= MaxLive)
                    {
                        _logger.LogWarning("Tuner: channel {Number} not started, {Max} are already playing", number, MaxLive);
                        return null;
                    }

                    s = new Session { Channel = ch, Dir = Path.Combine(_root, $"{number}-{Guid.NewGuid().ToString("N")[..8]}") };
                    Directory.CreateDirectory(s.Dir);
                    _sessions[number] = s;
                    var started = s;
                    _ = Task.Run(() => RunAsync(started), CancellationToken.None);
                    _logger.LogInformation("Tuner: channel {Number} started", number);
                }
            }
        }

        var deadline = DateTime.UtcNow.AddSeconds(15);
        while (!s.Stopped && DateTime.UtcNow < deadline)
        {
            try
            {
                if (File.Exists(s.Index))
                {
                    var text = await File.ReadAllTextAsync(s.Index, ct).ConfigureAwait(false);
                    if (text.Contains("#EXTINF", StringComparison.Ordinal))
                    {
                        var t = "?t=" + Uri.EscapeDataString(ticket);
                        return string.Join('\n', text.Split('\n').Select(l => l.Length > 0 && l[0] != '#' ? l.TrimEnd('\r') + t : l));
                    }
                }
            }
            catch (IOException)
            {
                // Being replaced right now; the next look gets it.
            }

            await Task.Delay(100, ct).ConfigureAwait(false);
        }

        return null;
    }

    public string? SegmentPath(int number, string name)
    {
        if (!SegmentNameRegex().IsMatch(name))
        {
            return null;
        }

        lock (_lock)
        {
            if (!_sessions.TryGetValue(number, out var s))
            {
                return null;
            }

            s.LastAccess = DateTime.UtcNow;
            var path = Path.Combine(s.Dir, name);
            return File.Exists(path) ? path : null;
        }
    }

    /// <summary>Plays the schedule into the session's folder, one ffmpeg run per show or card.</summary>
    private async Task RunAsync(Session s)
    {
        var ct = s.Cancel.Token;
        var at = DateTimeOffset.UtcNow;   // schedule time written up to so far
        var first = true;
        var failures = 0;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                var now = DateTimeOffset.UtcNow;
                if (at < now - TimeSpan.FromSeconds(20))
                {
                    at = now;   // fell behind (a stalled disk, a paused machine): rejoin the schedule
                }

                var next = Upcoming(s.Channel).FirstOrDefault(x => x.End - at > TimeSpan.FromSeconds(1));
                if (next is null)
                {
                    break;
                }

                // The burst fills the lead once; after that shows follow each other at normal
                // speed. Without this each show would add its own lead on top.
                var burst = Math.Clamp(LeadSeconds - (at - now).TotalSeconds, 0.5, LeadSeconds);
                var item = _library.GetItemById(next.ItemId);
                var card = at < next.Start || failures >= 2 || item is null || !File.Exists(item.Path);
                DateTimeOffset until;
                List<string> args;
                if (card)
                {
                    until = at < next.Start ? next.Start : new[] { next.End, at + TimeSpan.FromSeconds(30) }.Min();
                    args = await CardArgsAsync(s, at < next.Start ? next : null, item, until - at, ct).ConfigureAwait(false);
                }
                else
                {
                    until = next.End;
                    args = ShowArgs(item!, at - next.Start, until - at);
                }

                var sw = Stopwatch.StartNew();
                var ok = await RunFfmpegAsync(s, args, burst, first, ct).ConfigureAwait(false);
                if (ct.IsCancellationRequested)
                {
                    break;
                }

                if (ok)
                {
                    failures = 0;
                    first = false;
                    at = until;
                    continue;
                }

                // A bad file or a GPU that won't start. Try again from the current point,
                // without the GPU; if that fails too the card covers for the show.
                failures++;
                first = first && !File.Exists(s.Index);
                if (failures == 1 && sw.Elapsed < TimeSpan.FromSeconds(10) && !_gpuFailed && File.Exists(GpuDevice))
                {
                    _gpuFailed = true;
                    _logger.LogWarning("Tuner: channels switched to software encoding until Jellyfin restarts");
                }

                if (failures > 6)
                {
                    _logger.LogError("Tuner: channel {Number} gave up", s.Channel.Number);
                    break;
                }

                at = new[] { at + sw.Elapsed, DateTimeOffset.UtcNow }.Max();
                await Task.Delay(500, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Tuner: channel {Number} stopped on an error", s.Channel.Number);
        }

        lock (_lock)
        {
            StopLocked(s);
        }

        // Only now: ffmpeg is gone, so nothing writes into the folder again.
        TryDelete(s.Dir);
    }

    private bool Gpu => !_gpuFailed && File.Exists(GpuDevice);

    private List<string> ShowArgs(BaseItem item, TimeSpan offset, TimeSpan length)
    {
        var streams = item.GetMediaStreams();
        var video = streams.FirstOrDefault(x => x.Type == MediaStreamType.Video);
        var audio = streams.Where(x => x.Type == MediaStreamType.Audio && !x.IsExternal).ToList();
        var track = Math.Max(0, audio.FindIndex(x => x.IsDefault));

        // Film stays at film speed; forcing 24 fps to 30 makes pans stutter.
        var fps = (video?.RealFrameRate ?? video?.AverageFrameRate ?? 30) switch
        {
            > 23 and < 24.5f => ("24000/1001", 48),
            >= 24.5f and < 25.5f => ("25", 50),
            _ => ("30000/1001", 60),
        };
        var height = Gpu ? 1080 : 720;   // software 1080p would take several cores
        var args = new List<string>
        {
            "-ss", Sec(offset < TimeSpan.Zero ? TimeSpan.Zero : offset), "-t", Sec(length), "-i", item.Path,
            "-map", "0:v:0", "-map", $"0:a:{track}?", "-sn", "-dn",
            "-vf", $"yadif=0:-1:1,scale=w='min({height * 16 / 9},iw*sar)':h='min({height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,fps={fps.Item1}",
            // Old cartoons and new movies differ by 10+ dB; a channel should sit at one level.
            // Stereo first: leveling six channels doubles the work for the same result.
            "-af", "aformat=channel_layouts=stereo,loudnorm=I=-18:TP=-2:LRA=11",
        };
        args.AddRange(["-g", fps.Item2.ToString(CultureInfo.InvariantCulture)]);
        return args;
    }

    /// <summary>
    /// The card between shows: the next show's backdrop, darkened, with its name. With no
    /// next show (the current one can't be played) it just shows the channel's name.
    /// </summary>
    private async Task<List<string>> CardArgsAsync(Session s, ChannelSlot? next, BaseItem? item, TimeSpan length, CancellationToken ct)
    {
        var backdrop = new[] { item, (item as Episode)?.Series }
            .Select(i => i?.GetImagePath(ImageType.Backdrop, 0)).FirstOrDefault(p => p is not null && File.Exists(p));
        // Four soft bell notes going up, then quiet.
        var bells = string.Join('+', new[] { 523.25, 659.25, 783.99, 1046.5 }.Select((f, k) => string.Format(
            CultureInfo.InvariantCulture, "0.12*gte(t,{0})*exp(-2.2*(t-{0}))*(sin(2*PI*{1}*t)+0.35*sin(2*PI*{2}*t))", 0.6 + (k * 0.32), f, f * 2.76)));

        var vf = "scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,setsar=1,drawbox=x=0:y=ih*0.62:w=iw:h=ih*0.38:color=black@0.45:t=fill";
        if (File.Exists(Font))
        {
            string Text(string name, string value, int size, string y, string color)
            {
                // From a file, so no title can break out of the filter's quoting.
                var path = Path.Combine(s.Dir, name + ".txt");
                File.WriteAllText(path, value);
                return $",drawtext=fontfile={Font}:textfile={path}:expansion=none:fontcolor={color}:fontsize={size}:x=110:y={y}";
            }

            var channel = $"{s.Channel.Number}  {s.Channel.Name}";
            if (next is not null)
            {
                var size = Math.Clamp(3000 / Math.Max(1, next.Title.Length), 38, 84);
                vf += Text("label", "Up next", 38, "h*0.68", "0xE8D9A8") + Text("title", next.Title, size, "h*0.74", "white") + Text("channel", channel, 38, "h*0.88", "0xBFBFC8");
            }
            else
            {
                vf += Text("channel", channel, 84, "h*0.74", "white");
            }
        }

        if (next is not null && backdrop is not null)
        {
            vf = "eq=brightness=-0.22:saturation=0.8," + vf;
        }

        // Drawn once as a picture, then held. Scaling and lettering a big backdrop again for
        // every frame ran at under half speed on a small server (2026-12-24).
        const string Plain = "color=c=0x3a2a63:s=1920x1080:r=30000/1001";
        var picture = Path.Combine(s.Dir, "card.jpg");
        List<string> source = next is not null && backdrop is not null ? ["-i", backdrop] : ["-f", "lavfi", "-i", Plain];
        var drawn = await StartFfmpegAsync(
            s, ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", .. source, "-vf", vf, "-frames:v", "1", "-q:v", "2", picture], ct).ConfigureAwait(false);

        List<string> args = drawn
            ? ["-loop", "1", "-framerate", "30000/1001", "-t", Sec(length), "-i", picture]
            : ["-f", "lavfi", "-t", Sec(length), "-i", Plain];
        args.AddRange(["-f", "lavfi", "-t", Sec(length), "-i", $"aevalsrc=exprs='{bells}':s=48000", "-map", "0:v:0", "-map", "1:a:0"]);
        args.AddRange(["-vf", $"fade=t=in:d=0.5,fade=t=out:st={Sec(length - TimeSpan.FromSeconds(0.5))}:d=0.5", "-g", "60"]);
        return args;
    }

    private static string Sec(TimeSpan t) => Math.Max(0, t.TotalSeconds).ToString("0.###", CultureInfo.InvariantCulture);

    private async Task<bool> RunFfmpegAsync(Session s, List<string> args, double burst, bool first, CancellationToken ct)
    {
        var gpu = Gpu;
        var all = new List<string> { "-hide_banner", "-nostats", "-nostdin", "-loglevel", "error" };
        if (gpu)
        {
            all.AddRange(["-init_hw_device", "vaapi=va:" + GpuDevice, "-filter_hw_device", "va"]);
        }

        // Read limits belong to the input that follows them, so every input gets its own.
        foreach (var a in args)
        {
            if (a == "-i")
            {
                all.AddRange(["-readrate", "1", "-readrate_initial_burst", burst.ToString("0.#", CultureInfo.InvariantCulture)]);
            }

            all.Add(a);
        }

        all[all.IndexOf("-vf") + 1] += gpu ? ",format=nv12,hwupload" : ",format=yuv420p";
        all.AddRange(gpu
            ? ["-c:v", "h264_vaapi", "-profile:v", "high", "-b:v", "5M", "-maxrate", "7M", "-bufsize", "10M", "-bf", "0"]
            : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-maxrate", "5M", "-bufsize", "10M", "-sc_threshold", "0"]);
        all.AddRange(["-c:a", "aac", "-b:a", "160k", "-ac", "2", "-ar", "48000", "-map_metadata", "-1", "-map_chapters", "-1"]);
        if (first)
        {
            // Numbered by the clock, so a channel that stopped and started again carries on
            // counting up; players treat a number that goes backwards as a broken stream.
            all.AddRange(["-start_number", (DateTimeOffset.UtcNow.ToUnixTimeSeconds() / 2 % 100_000_000).ToString(CultureInfo.InvariantCulture)]);
        }

        all.AddRange([
            "-f", "hls", "-hls_time", "2", "-hls_list_size", "8",
            "-hls_flags", "append_list+delete_segments+independent_segments+omit_endlist+temp_file",
            "-hls_segment_filename", Path.Combine(s.Dir, "seg%09d.ts"), s.Index,
        ]);
        return await StartFfmpegAsync(s, all, ct).ConfigureAwait(false);
    }

    private async Task<bool> StartFfmpegAsync(Session s, List<string> args, CancellationToken ct)
    {
        var psi = new ProcessStartInfo(_encoder.EncoderPath)
        {
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        foreach (var a in args)
        {
            psi.ArgumentList.Add(a);
        }

        try
        {
            using var proc = Process.Start(psi)!;
            await using var kill = ct.Register(() =>
            {
                try
                {
                    proc.Kill(true);
                }
                catch (InvalidOperationException)
                {
                }
            });
            var errors = new StringBuilder();
            proc.ErrorDataReceived += (_, e) =>
            {
                lock (errors)
                {
                    if (e.Data is not null && errors.Length < 2000)
                    {
                        errors.AppendLine(e.Data);
                    }
                }
            };
            proc.BeginErrorReadLine();
            await proc.WaitForExitAsync(CancellationToken.None).ConfigureAwait(false);
            if (proc.ExitCode != 0 && !ct.IsCancellationRequested)
            {
                _logger.LogWarning("Tuner: channel {Number}: ffmpeg failed ({Code}): {Errors}", s.Channel.Number, proc.ExitCode, errors.ToString().Trim());
            }

            return proc.ExitCode == 0;
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            _logger.LogError(ex, "Tuner: could not start ffmpeg for channel {Number}", s.Channel.Number);
            return false;
        }
    }

    // Safe to call twice; the run loop deletes the folder once its ffmpeg has exited.
    private void StopLocked(Session s)
    {
        if (s.Stopped)
        {
            return;
        }

        s.Stopped = true;
        if (_sessions.TryGetValue(s.Channel.Number, out var current) && current == s)
        {
            _sessions.Remove(s.Channel.Number);
        }

        s.Cancel.Cancel();
        _logger.LogInformation("Tuner: channel {Number} stopped", s.Channel.Number);
    }

    private void Reap()
    {
        lock (_lock)
        {
            foreach (var s in _sessions.Values.Where(x => DateTime.UtcNow - x.LastAccess > IdleStop).ToList())
            {
                StopLocked(s);
            }
        }
    }

    private static void TryDelete(string dir)
    {
        try
        {
            if (Directory.Exists(dir))
            {
                Directory.Delete(dir, true);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
        }
    }

    public void Dispose()
    {
        _reaper.Dispose();
        lock (_lock)
        {
            foreach (var s in _sessions.Values.ToList())
            {
                StopLocked(s);
            }
        }
    }

    [GeneratedRegex(@"^(?<n>\d{1,3})\s*=\s*(?<name>[^|]+?)\s*(\|\s*(?<list>[^|]*?)\s*)?(\|\s*(?<from>\d\d-\d\d)\.\.(?<to>\d\d-\d\d)\s*)?$")]
    private static partial Regex SettingRegex();

    [GeneratedRegex(@"^seg\d{9}\.ts$")]
    private static partial Regex SegmentNameRegex();
}
