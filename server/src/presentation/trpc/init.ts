import { initTRPC } from "@trpc/server";
import { traced } from "../../infra/tracing";
import type { Context } from "../../usecases/context";

const t = initTRPC.context<Context>().create();

export const router = t.router;

/**
 * 手続きごとに計測する。ここが presentation 層の境目。
 *
 * 手続きはすべてこの procedure を土台にするので、包む場所はここだけで足りる。
 * 入力は載せない。共有の中身や削除コードがそのまま入っている。
 */
export const publicProcedure = t.procedure.use(({ ctx, path, type, next }) =>
  traced(`trpc.${path}`, () => next({ ctx }), { "rpc.type": type }),
);
