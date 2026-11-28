import { beforeAll, describe, expect, test } from "bun:test";
import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { Hono } from "hono";
import type { ILogger } from "../../infra/logger/types";
import { requestLog } from "./request-log";

function collector() {
  const lines: string[] = [];
  const logger: ILogger = {
    debug: () => {},
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(m),
    error: (m: string) => lines.push(`ERROR ${m}`),
    child: () => logger,
  };
  return { lines, logger };
}

function appWith(logger: ILogger) {
  const app = new Hono();
  app.use(requestLog(logger));
  app.get("/health", (c) => c.text("ok"));
  app.get("/api/x", (c) => c.text("ok"));
  app.get("/api/boom", (c) => c.text("no", 500));
  app.get("/api/bad", (c) => c.text("no", 400));
  return app;
}

describe("要求ログ", () => {
  test("経路と状態と所要時間が残る", async () => {
    const { lines, logger } = collector();
    await appWith(logger).request("/api/x");
    expect(lines[0]).toMatch(/method=GET/);
    expect(lines[0]).toMatch(/path=\/api\/x/);
    expect(lines[0]).toMatch(/status=200/);
    expect(lines[0]).toMatch(/ms=\d+/);
  });

  // 健康確認は 3 秒ごとに 2 系へ来る。残すと本物の記録が埋もれる。
  test("健康確認は残さない", async () => {
    const { lines, logger } = collector();
    await appWith(logger).request("/health");
    expect(lines).toEqual([]);
  });

  // 4xx は呼ぶ側の誤りで、こちらの異常ではない。error にすると本物が埋もれる。
  test("5xx だけを error にする", async () => {
    const { lines, logger } = collector();
    const app = appWith(logger);
    await app.request("/api/bad");
    await app.request("/api/boom");
    expect(lines[0]).not.toMatch(/^ERROR/);
    expect(lines[1]).toMatch(/^ERROR/);
  });

  // 問い合わせ文字列には資格情報が載ることがある。そのまま残すと配ってしまう。
  test("問い合わせ文字列は残さない", async () => {
    const { lines, logger } = collector();
    await appWith(logger).request("/api/x?token=secret-value");
    expect(lines[0]).not.toContain("secret-value");
  });
  // パスの一部がそのまま資格情報になっている経路がある (共有 URL)。実際の
  // 値を書くと、ログを読める相手に共有先を配ってしまう。当たった型だけ残す。
  test("経路に埋め込まれた値は残さない", async () => {
    const { lines, logger } = collector();
    const app = new Hono();
    app.use(requestLog(logger));
    app.get("/s/:id", (c) => c.text("ok"));
    await app.request("/s/SECRET-SHARE-KEY");
    expect(lines[0]).not.toContain("SECRET-SHARE-KEY");
    expect(lines[0]).toContain("path=/s/:id");
  });
});

// Yuniview は SERVER のスパンを 1 件の要求として数える。これが無いと、
// 要求が来ていても 0 件に見える (実際にそうなっていた)。
describe("要求のスパン", () => {
  const exporter = new InMemorySpanExporter();

  beforeAll(() => {
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    trace.setGlobalTracerProvider(
      new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
      }),
    );
  });

  async function spansOf(path: string, app: Hono) {
    exporter.reset();
    await app.request(path);
    return exporter.getFinishedSpans();
  }

  test("要求ごとに SERVER のスパンが 1 つでき、方法・経路・状態が載る", async () => {
    const { lines, logger } = collector();
    const spans = await spansOf("/api/x", appWith(logger));
    expect(spans).toHaveLength(1);
    expect(spans[0].kind).toBe(SpanKind.SERVER);
    expect(spans[0].name).toBe("GET /api/x");
    expect(spans[0].attributes).toEqual({
      "http.request.method": "GET",
      "http.route": "/api/x",
      "http.response.status_code": 200,
    });
    expect(spans[0].status.code).not.toBe(SpanStatusCode.ERROR);
    // ログとトレースを同じ id で引けること。
    expect(lines[0]).toContain(`trace_id=${spans[0].spanContext().traceId}`);
  });

  // 4xx は呼ぶ側の誤り。失敗に数えると本物の異常が埋もれる。
  test("5xx だけを失敗にする", async () => {
    const { logger } = collector();
    const app = appWith(logger);
    const [bad] = await spansOf("/api/bad", app);
    const [boom] = await spansOf("/api/boom", app);
    expect(bad.attributes["http.response.status_code"]).toBe(400);
    expect(bad.status.code).not.toBe(SpanStatusCode.ERROR);
    expect(boom.attributes["http.response.status_code"]).toBe(500);
    expect(boom.status.code).toBe(SpanStatusCode.ERROR);
  });

  // 共有 URL のパスと問い合わせ文字列には資格情報が載る。トレースを読める
  // 相手に配らないよう、当たった型だけを載せる。
  test("経路の値と問い合わせ文字列は載せない", async () => {
    const { logger } = collector();
    const app = new Hono();
    app.use(requestLog(logger));
    app.get("/s/:id", (c) => c.text("ok"));
    const [span] = await spansOf("/s/SECRET-SHARE-KEY?token=secret-value", app);
    const dump = JSON.stringify([span.name, span.attributes]);
    expect(dump).not.toContain("SECRET-SHARE-KEY");
    expect(dump).not.toContain("secret-value");
    expect(span.attributes["http.route"]).toBe("/s/:id");
  });

  // 型だけにすると tRPC が /api/trpc/* に潰れ、どの手続きが遅いのかが
  // 分からなくなる。ここは手続きの名前しか入らないので残す。
  test("tRPC は手続きの名前まで載せる", async () => {
    const { logger } = collector();
    const app = new Hono();
    app.use(requestLog(logger));
    app.all("/api/trpc/*", (c) => c.text("ok"));
    const [span] = await spansOf(
      "/api/trpc/publishedAnalysis.get?input=secret-value",
      app,
    );
    expect(span.attributes["http.route"]).toBe(
      "/api/trpc/publishedAnalysis.get",
    );
    expect(JSON.stringify(span.attributes)).not.toContain("secret-value");
  });

  // 健康確認を要求として数えると、本物の利用が見えなくなる。
  test("健康確認はスパンを張らない", async () => {
    const { logger } = collector();
    expect(await spansOf("/health", appWith(logger))).toHaveLength(0);
  });
});
