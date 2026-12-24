using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.Tuner.Api;

/// <summary>
/// DJ Mode: passes the Music page's requests on to Fretzpod's DJ helper, which isn't
/// reachable from browsers. The caller's own sign-in goes along: the helper asks Jellyfin
/// who it is and what they can see, so it only ever picks songs from their libraries.
/// Only the three calls below are passed on, and the address is the admin's setting.
/// </summary>
[ApiController]
[Route("Tuner/dj")]
public partial class DjController : ControllerBase
{
    private const int MaxBody = 64 * 1024;
    private static readonly string[] Scripts = ["main", "player", "mp4mux", "api", "util"];
    private readonly IHttpClientFactory _http;
    private readonly ILogger<DjController> _logger;

    public DjController(IHttpClientFactory http, ILogger<DjController> logger)
    {
        _http = http;
        _logger = logger;
    }

    /// <summary>Gets the helper's address, or null when it isn't set up.</summary>
    internal static Uri? Helper =>
        Uri.TryCreate(Plugin.Instance?.Configuration.DjUrl?.Trim().TrimEnd('/') + "/dj/api/", UriKind.Absolute, out var u)
        && (u.Scheme == Uri.UriSchemeHttp || u.Scheme == Uri.UriSchemeHttps) ? u : null;

    [HttpGet("status")]
    [Authorize]
    public Task<ActionResult> Status(CancellationToken ct) => Pass(HttpMethod.Get, "status", null, ct);

    [HttpPost("set")]
    [Authorize]
    [RequestSizeLimit(MaxBody)]
    public async Task<ActionResult> Set(CancellationToken ct)
    {
        using var reader = new StreamReader(Request.Body, Encoding.UTF8);
        var body = await reader.ReadToEndAsync(ct).ConfigureAwait(false);
        return await Pass(HttpMethod.Post, "set", body, ct).ConfigureAwait(false);
    }

    [HttpGet("blend/{pair}.aac")]
    [Authorize]
    public async Task<ActionResult> Blend(string pair, CancellationToken ct) =>
        Pair().IsMatch(pair) ? await Pass(HttpMethod.Get, $"blend/{pair}.aac", null, ct).ConfigureAwait(false) : NotFound();

    /// <summary>
    /// The page's scripts. The version is in the path, not a query: they import each other by
    /// relative address, and this way an update replaces all of them together.
    /// </summary>
    [HttpGet("{version}/{name}.js")]
    [AllowAnonymous]
    public ActionResult Script(string version, string name)
    {
        var stream = Scripts.Contains(name) ? Assembly.GetExecutingAssembly().GetManifestResourceStream($"Tuner.Web.dj.{name}.js") : null;
        if (stream is null)
        {
            return NotFound();
        }

        Response.Headers.CacheControl = "public, max-age=604800";
        return File(stream, "application/javascript; charset=utf-8");
    }

    [GeneratedRegex("^[0-9a-f]{32}-[0-9a-f]{32}\\z")]
    private static partial Regex Pair();

    private async Task<ActionResult> Pass(HttpMethod method, string path, string? body, CancellationToken ct)
    {
        if (Helper is not { } helper)
        {
            return NotFound();
        }

        try
        {
            using var req = new HttpRequestMessage(method, new Uri(helper, path));
            req.Headers.TryAddWithoutValidation("Authorization", Request.Headers.Authorization.ToString());
            if (body is not null)
            {
                req.Content = new StringContent(body, Encoding.UTF8, "application/json");
            }

            using var resp = await _http.CreateClient(PluginServiceRegistrator.ApiClient).SendAsync(req, ct).ConfigureAwait(false);
            var bytes = await resp.Content.ReadAsByteArrayAsync(ct).ConfigureAwait(false);
            Response.Headers.CacheControl = "no-store";
            Response.Headers.XContentTypeOptions = "nosniff";
            Response.StatusCode = (int)resp.StatusCode;
            // Never the helper's word for what it is.
            return File(bytes, resp.IsSuccessStatusCode && path.StartsWith("blend/", StringComparison.Ordinal) ? "audio/aac" : "application/json");
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException && !ct.IsCancellationRequested)
        {
            _logger.LogWarning("Tuner: the DJ helper didn't answer: {Message}", ex.Message);
            return StatusCode(StatusCodes.Status502BadGateway);
        }
    }
}
