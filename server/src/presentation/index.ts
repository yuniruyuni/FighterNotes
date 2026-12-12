import { Hono } from "hono";
import { compress } from "hono/compress";
import { createDatabaseReadiness } from "../infra/db";
import type { Context } from "../usecases/context";
import { securityHeaders } from "./http-security";
import { requestLog } from "./middleware/request-log";
import { registerPublishedAnalysisRoutes } from "./published-analysis-routes";
import { registerStaticRoutes } from "./static-routes";
import { registerTrpcHttpRoutes } from "./trpc/http";

export function createApp(ctx: Context) {
  const app = new Hono();

  // いちばん外側に置く。内側で何が起きても 1 行は残る。
  app.use(requestLog(ctx.logger));
  app.use(compress());
  app.use(securityHeaders());
  app.get("/health", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ status: "ok" });
  });

  // Do not register the SPA, public shares, API or usage collection after closure.
  if (ctx.config.serviceClosed) {
    app.use("*", async (c, next) => {
      c.header("Cache-Control", "no-store");
      await next();
    });
    app.get("/ready", (c) => c.json({ status: "ready" }));
    app.all("/api", (c) => c.body(null, 410));
    app.all("/api/*", (c) => c.body(null, 410));
    app.get("*", (c) => c.html(CLOSED_PAGE));
    app.all("*", (c) => c.body(null, 410));
    return app;
  }

  app.post("/api/usage/visit", async (c) => {
    c.header("Cache-Control", "no-store");
    const id = c.req.header("X-Yuniview-Visit") ?? "";
    if (!/^[a-f0-9-]{36}$/.test(id)) return c.body(null, 400);
    try {
      const response = await fetch("http://localhost/visit", {
        unix: "/run/yuniview-otlp/usage.sock",
        method: "POST",
        body: id,
        signal: AbortSignal.timeout(1500),
      });
      return c.body(null, response.status === 204 ? 204 : 503);
    } catch {
      return c.body(null, 503);
    }
  });

  const readiness = createDatabaseReadiness(ctx.db, ctx.logger);
  app.get("/ready", async (c) => {
    c.header("Cache-Control", "no-store");
    if (await readiness.check()) return c.json({ status: "ready" });
    return c.json({ status: "unavailable" }, 503);
  });

  registerPublishedAnalysisRoutes(app, ctx);
  registerTrpcHttpRoutes(app, ctx);
  registerStaticRoutes(app, ctx.config.staticDir);

  return app;
}

const CLOSED_PAGE = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>配信終了のお知らせ | Fighter Notes</title>
  <style>
    body { margin: 0; min-height: 100svh; display: grid; place-items: center;
      color: #253247; background: #f6f8fb; font-family: system-ui, sans-serif; }
    main { padding: 1.25rem; text-align: center; }
    p { color: #53647c; letter-spacing: .08em; }
    h1 { font-size: clamp(1rem, 4.5vw, 1.65rem); line-height: 1.7; }
  </style>
</head>
<body>
  <main>
    <p>Fighter Notes</p>
    <h1>このアプリは配信を終了しました</h1>
  </main>
</body>
</html>`;
