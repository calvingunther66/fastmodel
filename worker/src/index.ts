/**
 * Cloudflare Worker entry. The whole app runs inside ONE SQLite-backed Durable Object
 * (`Scheduler`), which gives the Python code's synchronous single-process file semantics.
 * The outer Worker only forwards API/feed requests to it; the built React app is served
 * by the static-assets binding (see wrangler.jsonc: run_worker_first lists the dynamic paths).
 */
import { DurableObject } from "cloudflare:workers";
import { App } from "./app";
import type { Env } from "./config";
import { SqlFiles } from "./files";

export class Scheduler extends DurableObject<Env> {
  private app: App;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.app = new App(new SqlFiles(ctx.storage.sql), env);
  }
  fetch(request: Request): Promise<Response> {
    return this.app.handle(request);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Never run with the Python default password: stay closed until both secrets exist.
    if (!env.APP_PASSWORD || !env.SECRET_KEY) {
      return new Response(JSON.stringify({ detail: "not configured: set the APP_PASSWORD and SECRET_KEY secrets" }),
        { status: 503, headers: { "content-type": "application/json" } });
    }
    const stub = env.SCHEDULER.get(env.SCHEDULER.idFromName("main"));
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
