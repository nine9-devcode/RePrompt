using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.FileProviders;
using RePrompt.Api.Data;
using RePrompt.Api.Endpoints;
using RePrompt.Api.Services;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddDbContext<AppDbContext>(options =>
    options.UseSqlite(builder.Configuration.GetConnectionString("DefaultConnection")));

builder.Services.AddSingleton<ImageStorageService>();
builder.Services.AddHostedService<ThumbnailBackfillService>();

// Turns unhandled exceptions and bare status codes into RFC 7807 responses instead of
// raw 500s, so the Angular client always gets a parseable error body.
builder.Services.AddProblemDetails();

builder.Services.AddOpenApi();

var allowedOrigins = builder.Configuration.GetSection("Cors:AllowedOrigins").Get<string[]>()
                     ?? ["http://localhost:4200"];

builder.Services.AddCors(options =>
{
    options.AddPolicy("AllowAngular", policy =>
    {
        policy.WithOrigins(allowedOrigins)
              .AllowAnyMethod()
              .AllowAnyHeader();
    });
});

// Kestrel's default request body cap (~28MB) is below the upload limit, so a large but
// legal image would be rejected with a 413 before the handler ever ran.
const long MaxRequestBodyBytes = ImageStorageService.MaxFileSizeBytes + (1024 * 1024);
builder.Services.Configure<FormOptions>(options => options.MultipartBodyLengthLimit = MaxRequestBodyBytes);
builder.WebHost.ConfigureKestrel(options => options.Limits.MaxRequestBodySize = MaxRequestBodyBytes);

var app = builder.Build();

// A fresh clone has no database file at all. Applying migrations at startup means
// `dotnet run` works without a manual `dotnet ef database update`.
using (var scope = app.Services.CreateScope())
{
    scope.ServiceProvider.GetRequiredService<AppDbContext>().Database.Migrate();
}

// BadHttpRequestException already carries the right status (e.g. 400 for a malformed
// JSON body); without this selector the handler would report all of them as 500.
app.UseExceptionHandler(new ExceptionHandlerOptions
{
    StatusCodeSelector = exception => exception is BadHttpRequestException badRequest
        ? badRequest.StatusCode
        : StatusCodes.Status500InternalServerError
});
app.UseStatusCodePages();

if (app.Environment.IsDevelopment())
{
    app.MapOpenApi();
}

// No UseHttpsRedirection: this is served over http://localhost with no HTTPS endpoint, so
// the middleware could only log "Failed to determine the https port" and do nothing.
// Behind a reverse proxy, TLS and the redirect to it belong to the proxy.

// CORS must run before the endpoints and static files it applies to.
app.UseCors("AllowAngular");

var imageStorage = app.Services.GetRequiredService<ImageStorageService>();

// Serve only the uploads folder, and only as known image types. The previous
// `UseStaticFiles()` exposed all of wwwroot and would happily serve an uploaded
// .html or .svg as active content from the API's own origin.
var uploadContentTypes = new FileExtensionContentTypeProvider(new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
{
    [".png"] = "image/png",
    [".jpg"] = "image/jpeg",
    [".jpeg"] = "image/jpeg",
    [".webp"] = "image/webp",
    [".gif"] = "image/gif",
});

static void HardenImageResponse(StaticFileResponseContext context)
{
    var headers = context.Context.Response.Headers;
    headers.XContentTypeOptions = "nosniff";
    headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
}

app.UseStaticFiles(new StaticFileOptions
{
    FileProvider = new PhysicalFileProvider(imageStorage.UploadsDirectory),
    RequestPath = ImageStorageService.RequestPath,
    ContentTypeProvider = uploadContentTypes,
    ServeUnknownFileTypes = false,
    OnPrepareResponse = HardenImageResponse,
});

// Thumbnails are always WebP and are content-addressed by a GUID, so they can be
// cached hard — a given url's bytes never change.
app.UseStaticFiles(new StaticFileOptions
{
    FileProvider = new PhysicalFileProvider(imageStorage.ThumbnailsDirectory),
    RequestPath = ImageStorageService.ThumbnailRequestPath,
    ContentTypeProvider = uploadContentTypes,
    ServeUnknownFileTypes = false,
    OnPrepareResponse = context =>
    {
        HardenImageResponse(context);
        context.Context.Response.Headers.CacheControl = "public, max-age=31536000, immutable";
    },
});

var api = app.MapGroup("/api");
api.MapHealthEndpoints();
api.MapPromptEndpoints();
api.MapUploadEndpoints();
api.MapBackupEndpoints();

MapWebApp(app);

app.Run();

// Serves the built Angular app from this process, so one port is the whole application
// and no Node.js is needed at runtime. If there is no build yet the API runs on its own;
// `npm start` (ng serve on :4200) still works for development and reaches this API
// through CORS.
static void MapWebApp(WebApplication app)
{
    var configured = app.Configuration["WebApp:RootPath"] ?? "../../frontend/dist/frontend/browser";
    var root = Path.GetFullPath(Path.Combine(app.Environment.ContentRootPath, configured));

    if (!File.Exists(Path.Combine(root, "index.html")))
    {
        app.Logger.LogInformation(
            "No web build at {WebRoot}; serving the API only. Run `npm run build` in frontend/ to include the app.",
            root);
        return;
    }

    var files = new PhysicalFileProvider(root);

    // Angular puts a content hash in bundle names (main-J5CVX32L.js), so those never change
    // and can be cached for good. Everything else (index.html, the icons) must be
    // revalidated, or a rebuild would not show up until the cache expired.
    static void SetCaching(StaticFileResponseContext context) =>
        context.Context.Response.Headers.CacheControl =
            HashedAsset().IsMatch(context.File.Name) ? "public, max-age=31536000, immutable" : "no-cache";

    app.UseStaticFiles(new StaticFileOptions { FileProvider = files, OnPrepareResponse = SetCaching });

    // An unknown /api path has to stay a JSON 404. Without this it would match the
    // client-route fallback below and come back as a 200 HTML page.
    app.MapFallback("/api/{**path}", () => Results.NotFound());

    // Client-side routes such as /settings or /edit/42 have no file on disk. Hand them
    // index.html and let the Angular router take over. The default pattern only matches
    // paths without a file extension, so a missing /favicon.png is still a real 404.
    app.MapFallbackToFile("index.html", new StaticFileOptions { FileProvider = files, OnPrepareResponse = SetCaching });

    app.Logger.LogInformation("Serving the web app from {WebRoot}", root);
}

internal static partial class Program
{
    [System.Text.RegularExpressions.GeneratedRegex(@"-[A-Z0-9]{8}\.(js|css|woff2?)$")]
    private static partial System.Text.RegularExpressions.Regex HashedAsset();
}
