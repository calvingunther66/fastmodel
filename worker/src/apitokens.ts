/** Port of server/apitokens.py — hashed bearer tokens for agent access. */
import { createHash, timingSafeEqual } from "node:crypto";
import { CAPABILITIES } from "./accounts";
import type { Files } from "./files";
import { J, isoNow, tokenHex, tokenUrlsafe } from "./util";

const PREFIX = "sk_sched_";
const sha = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

export class ApiTokenStore {
  private path = "api_tokens.json";
  constructor(private files: Files) {}
  private read(): J { const t = this.files.readText(this.path); return t ? JSON.parse(t) : { tokens: [] }; }
  private write(d: J) { this.files.writeText(this.path, JSON.stringify(d)); }

  list(): J[] { return this.read().tokens.map((t: J) => { const { token_hash: _h, ...rest } = t; return rest; }); }

  create(name: string, capabilities: string[]): [J, string] {
    const caps = (capabilities ?? []).filter((c) => CAPABILITIES.includes(c));
    const token = PREFIX + tokenUrlsafe(32);
    const record = {
      id: tokenHex(8), name: ((name ?? "") || "agent").trim(), token_hash: sha(token),
      capabilities: caps, created_at: isoNow(), last_used: null as string | null,
    };
    const data = this.read();
    data.tokens.push(record);
    this.write(data);
    const { token_hash: _h, ...pub } = record;
    return [pub, token];
  }

  revoke(id: string): void {
    const data = this.read();
    data.tokens = data.tokens.filter((t: J) => t.id !== id);
    this.write(data);
  }

  verify(token: string): J | null {
    if (!token || !token.startsWith(PREFIX)) return null;
    const h = Buffer.from(sha(token));
    const data = this.read();
    for (const t of data.tokens) {
      const th = Buffer.from(t.token_hash);
      if (th.length === h.length && timingSafeEqual(th, h)) {
        t.last_used = isoNow();
        this.write(data);
        return {
          username: `token:${t.name}`, role: "member", person: null,
          capabilities: t.capabilities, protected: false, is_token: true,
        };
      }
    }
    return null;
  }
}
