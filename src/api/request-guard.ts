// The outermost check on every request, sign-in on or off. In single-owner
// mode the board has no credentials to ask for, so a web page open in the
// owner's browser must be told apart from the board's own pages:
//
//   - Host: a DNS name the board doesn't know as its own is refused, which
//     stops DNS rebinding (an attacker's name resolving to this machine).
//     IP literals pass: rebinding needs a name.
//   - Origin: a write from another origin is refused (cross-site request
//     forgery). Tools that send no Origin (CLI, hooks, agents) pass.
//   - Content-Type: a write with a body must be JSON, which a cross-site
//     page cannot send without a preflight the board never grants.
import { hostname as machineName } from "node:os";

export interface RequestGuardOptions {
  /** WISSEL_PUBLIC_URL: its host and origin are the board's own too. */
  publicUrl?: string;
  /** The address the board listens on (WISSEL_BIND). */
  bindHostname?: string;
  /** This machine's name; tests pass their own. */
  machine?: string;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The routes whose body is not JSON, and what each takes instead. */
const OTHER_BODIES: Record<string, RegExp> = {
  "/voice": /^multipart\/form-data\s*(;|$)/i,
  "/auth/login": /^application\/x-www-form-urlencoded\s*(;|$)/i,
};

const JSON_BODY = /^application\/json\s*(;|$)/i;

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** Returns the refusal for a request, or undefined to let it through. */
export function requestGuard(opts: RequestGuardOptions = {}): (req: Request) => Response | undefined {
  const publicUrl = opts.publicUrl ? parseUrl(opts.publicUrl) : undefined;
  const machine = (opts.machine ?? machineName()).toLowerCase();
  const names = new Set(["localhost", machine, `${machine}.local`]);
  if (publicUrl) names.add(publicUrl.hostname);
  if (opts.bindHostname) names.add(opts.bindHostname.toLowerCase());

  const ownName = (name: string) =>
    names.has(name) || name.endsWith(".localhost") || name.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(name);

  const refuse = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } });

  return (req) => {
    const host = req.headers.get("host")?.toLowerCase();
    if (host !== undefined) {
      const parsed = /[/\\?#@]/.test(host) ? undefined : parseUrl(`http://${host}`);
      if (!parsed || !ownName(parsed.hostname)) {
        return refuse(403, "unknown Host: set WISSEL_PUBLIC_URL to the address you reach the board at");
      }
    }
    if (SAFE_METHODS.has(req.method)) return undefined;

    const origin = req.headers.get("origin");
    if (origin !== null) {
      const from = parseUrl(origin);
      const own = from !== undefined && (from.host === host || from.origin === publicUrl?.origin);
      if (!own) return refuse(403, "the Origin must be the board's own");
    }

    const length = req.headers.get("content-length");
    const hasBody = req.headers.has("transfer-encoding") || (length !== null && length !== "0");
    if (hasBody) {
      const type = req.headers.get("content-type") ?? "";
      const other = OTHER_BODIES[new URL(req.url).pathname];
      if (!JSON_BODY.test(type) && !other?.test(type)) return refuse(415, "send the body as Content-Type: application/json");
    }
    return undefined;
  };
}
