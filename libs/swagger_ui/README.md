# swagger_ui

Embed Swagger UI directly in a Blood `http.App` — no separate Swagger UI service or Docker container.

`swagger_ui.Docs` is a wrapping `http.App` layer. It keeps every route of the inner application and adds:

- `GET /docs` (and `/docs/`) — Swagger UI HTML page
- `GET /docs/openapi.json` — the OpenAPI JSON document supplied to the layer
- `HEAD` on both paths; other methods answer `405 Method Not Allowed`

## Usage with `@derive(http.Api)`

```blood
namespace bank_api

@derive(http.Api)
service Bank {
    @http.get(path: "/accounts/{id}")
    fn account(id: u64) -> str
}

layer Bank.Live: Bank {
    fn account(id: u64) -> str { "account $id" }
}

pub fn main() fails { std.sys.IoError, http.RouteConflict } {
    provide {
        std.sys.Host,
        Bank.Live,
        Bank.Http.App,
        swagger_ui.Docs(Bank.Http.contract().openapi()),
    } {
        std.sys.Stdio.eprintln("http://localhost:8080/docs")
        http.serve(8080)?
    }
}
```

`swagger_ui.Docs(spec)` uses the default `Config`: UI at `/docs`, OpenAPI JSON at
`/docs/openapi.json`, assets loaded from `https://unpkg.com/swagger-ui-dist@5.36.0`.

## Custom configuration

Use `swagger_ui.DocsWithConfig(spec, config)` with `swagger_ui.Config`:

```blood
swagger_ui.DocsWithConfig(
    Bank.Http.contract().openapi(),
    swagger_ui.Config {
        path: "/api/docs",
        spec_path: "/api/openapi.json",   // empty derives "<path>/openapi.json"
        title: "Bank API",
        assets_base: "https://cdn.example.com/swagger-ui/5.36.0",
        doc_expansion: "full",
        persist_authorization: true,
        deep_linking: true,
    },
)
```

Config fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `path` | `"/docs"` | Swagger UI page path (trailing slash ignored) |
| `spec_path` | `""` | OpenAPI JSON path; empty derives `path + "/openapi.json"` |
| `title` | `"API Docs"` | HTML `<title>` |
| `assets_base` | `"https://unpkg.com/swagger-ui-dist@5.36.0"` | Base URL for `swagger-ui.css` and `swagger-ui-bundle.js` |
| `doc_expansion` | `"list"` | `"list"`, `"full"` or `"none"` |
| `persist_authorization` | `true` | Persist the `Authorize` dialog state |
| `deep_linking` | `true` | Update the URL when selecting an operation |

The docs paths take precedence over inner routes at the same paths. Other paths and methods are
forwarded to the inner `http.App`.

## Offline / self-hosted assets

The default assets come from unpkg. To keep Swagger UI fully self-hosted or offline, download the
`swagger-ui-dist` package (`swagger-ui.css` and `swagger-ui-bundle.js` are the required files),
serve them from your own static host, and set `assets_base` to that URL.

## Manual handler API

For a custom `http.App` that does not want to use the wrapping layer:

- `swagger_ui.html(spec_url, config) -> str` — render the HTML shell.
- `swagger_ui.respond(path, config, spec_json) -> Option<http.Response>` — answer docs/spec requests.
- `swagger_ui.docs_path(config) -> str` and `swagger_ui.spec_path(config) -> str` — normalized paths.

## Notes

- The OpenAPI document is whatever string is passed to `Docs` / `DocsWithConfig`; typically
  `{Service}.Http.contract().openapi()`. Blood's current `http.openapi` emits OpenAPI 3.1 with
  paths, methods, summaries, operation IDs and success statuses (no request/response schemas yet).
- The spec is captured once when the layer is constructed and served unchanged.
