import { createCtx } from "./context";
import type { Env } from "./env";
import { errorResponse, HttpError } from "./http";
import { Router } from "./router";
import { registerAdminRoutes } from "./routes/admin";
import { registerAuthRoutes } from "./routes/auth";
import { registerFileRoutes } from "./routes/files";
import { registerShareRoutes } from "./routes/share";
import { registerTransferRoutes } from "./routes/transfer";

export { ControlPlane } from "./control/do";

const router = new Router();
registerAuthRoutes(router);
registerFileRoutes(router);
registerTransferRoutes(router);
registerShareRoutes(router);
registerAdminRoutes(router);

export default {
  async fetch(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
    const ctx = createCtx(env, request, exec);
    const { pathname } = ctx.url;
    if (!pathname.startsWith("/api/") && !pathname.startsWith("/b/")) {
      // Static UI. Security headers for it come from public/_headers.
      return env.ASSETS.fetch(request);
    }
    try {
      if (request.method === "OPTIONS") throw new HttpError(405, "不支持跨域请求", "method_not_allowed");
      const match = router.match(request.method, pathname);
      if (!match) throw new HttpError(404, "接口不存在", "not_found");
      ctx.params = match.params;
      return await match.handler(ctx);
    } catch (error) {
      return errorResponse(error);
    }
  },
} satisfies ExportedHandler<Env>;
