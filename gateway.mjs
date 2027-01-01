/**
 * Client of the Simlock gateway's HTTP API (0.13.0).
 *
 * It holds the pool's token, so nothing it throws or returns may carry it. The
 * gateway's own error texts stay here too: they can name leases of other
 * agents of the instance. A caller gets a status, a code and our text.
 */

const CALL_MS = 15_000;
const EXEC_MS = 60_000;

/** code → text. The codes above the line are this client's own. */
const MESSAGES = new Map([
  ["BAD_ADDRESS", "The address of the emulator pool must be an https: address without a user, query or fragment (http: only for this computer)."],
  ["BAD_TOKEN", "The token of the emulator pool is empty or has characters a token cannot have."],
  ["UNREACHABLE", "The emulator pool cannot be reached."],
  ["TIMEOUT", "The emulator pool did not answer in time."],
  ["ABORTED", "The call to the emulator pool was stopped."],
  ["BAD_ANSWER", "The emulator pool gave an answer this plugin does not understand."],
  ["LEASE_NOT_LISTED", "The emulator pool does not list your emulator now."],
  ["REQUEST_OPEN", "The emulator pool still works on an earlier request of yours."],
  ["EXEC_INCOMPLETE", "The emulator pool ended the command's output without saying how the command ended."],
  // -------------------------------------------------------------------------
  ["ADMISSION_DENIED", "The rules of the emulator pool do not allow this request."],
  ["ADMISSION_FAILED", "The emulator pool could not check its rules for this request. Try again later."],
  ["BAD_REQUEST", "The emulator pool did not accept the request as written."],
  ["EXEC_LEASE_ENDED", "The emulator went back to the pool while the command ran."],
  ["EXEC_TIMEOUT", "The command on the emulator ran too long and was stopped."],
  ["FORBIDDEN", "The token of the emulator pool does not allow this."],
  ["IDEMPOTENCY_CONFLICT", "The emulator pool already has a different request under the same id."],
  ["INSUFFICIENT_DISK_SPACE", "The computers of the emulator pool are out of disk space."],
  ["NO_CAPACITY", "The emulator pool has no free emulator now."],
  ["PASSTHROUGH_REFUSED", "The emulator pool does not allow this command."],
  ["PROVISION_FAILED", "The emulator pool could not prepare the emulator."],
  ["QUEUE_TIMEOUT", "The request waited too long for a free emulator."],
  ["REQUESTER_ALREADY_LEASED", "This Bridex instance has reached its limit of emulators or waiting requests in the pool."],
  ["REQUEST_NOT_CANCELLABLE", "The request can no longer be cancelled: its emulator is being prepared or was already given out."],
  ["RUNTIME_MISSING", "The emulator pool does not have this Android version."],
  ["UNAUTHENTICATED", "The emulator pool does not accept the token or key."],
  ["UNKNOWN_LEASE", "The emulator pool does not know this lease: it has ended."],
  ["UNKNOWN_LEASE_REQUEST", "The emulator pool does not know this request any more."],
  ["UNKNOWN_MODEL", "The emulator pool does not have this kind of device."],
  ["UNSUPPORTED_MEDIA_TYPE", "The emulator pool did not accept the format of the request."],
  ["WORKER_UNREACHABLE", "The computer that runs the emulator does not answer now. The emulator is still reserved."],
]);

/** The plugin's own text for a code of the gateway. */
export function explain(code, status = 0) {
  return MESSAGES.get(code) ?? `The emulator pool refused the request${status ? ` (HTTP ${status})` : ""}.`;
}

export class GatewayError extends Error {
  /**
   * @param {number} status HTTP status; 0 when there was no answer
   * @param {string} code the gateway's code or one of this client's own
   */
  constructor(status, code) {
    super(explain(code, status));
    this.name = "GatewayError";
    this.status = status;
    this.code = code;
  }
}

/** A code is a word of the gateway's contract; anything else is text and is dropped. */
const safeCode = (code) => (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "BAD_ANSWER");

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v !== "";

function baseAddress(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new GatewayError(0, "BAD_ADDRESS");
  }
  const loopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(parsed.hostname);
  const allowed = parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback);
  if (!allowed || parsed.username || parsed.password || parsed.search || parsed.hash) throw new GatewayError(0, "BAD_ADDRESS");
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

/** The events of a server-sent event stream, however it is cut into chunks. */
async function* serverEvents(body) {
  const decoder = new TextDecoder();
  let rest = "";
  let event = "message";
  let data = [];
  for await (const chunk of body) {
    rest += decoder.decode(chunk, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop();
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line === "") {
        if (data.length) yield { event, data: data.join("\n") };
        event = "message";
        data = [];
        continue;
      }
      const [, field, value] = /^([^:]*)(?:: ?(.*))?$/s.exec(line);
      if (field === "event") event = value ?? "";
      else if (field === "data") data.push(value ?? "");
    }
  }
}

/**
 * @param {object} options
 * @param {string} options.url address of the gateway
 * @param {string} options.token the pool's token
 * @param {number} [options.callMs] limit of one call; a waiting call gets its wait on top
 * @param {number} [options.execMs] limit of one command
 */
export function createGateway({ url, token, callMs = CALL_MS, execMs = EXEC_MS }) {
  const base = baseAddress(url);
  // fetch would put a token it cannot send into its error text
  if (!/^[\x21-\x7e]+$/.test(token ?? "")) throw new GatewayError(0, "BAD_TOKEN");

  /**
   * One call; `read` gets the good answer. The time limit covers the body too.
   * No error of fetch goes on, not even as `cause`.
   */
  async function call(method, path, { body, headers, limitMs = callMs, signal, read = readJson } = {}) {
    const limit = AbortSignal.timeout(limitMs);
    let status = 0;
    try {
      const res = await fetch(base + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // the token goes to the configured address and nowhere else
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
      status = res.status;
      if (!res.ok) throw new GatewayError(status, safeCode((await readJson(res))?.error?.code));
      return await read(res);
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      if (signal?.aborted) throw new GatewayError(0, "ABORTED");
      if (limit.aborted) throw new GatewayError(0, "TIMEOUT");
      throw new GatewayError(0, "UNREACHABLE");
    }
  }

  async function readJson(res) {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new GatewayError(res.status, "BAD_ANSWER");
    }
  }

  const discard = async (res) => {
    await res.body?.cancel();
  };

  /** A field of an answer, or BAD_ANSWER when the answer is not what the contract says. */
  const pick = (answer, name, valid) => {
    if (!isObject(answer) || !valid(answer[name])) throw new GatewayError(200, "BAD_ANSWER");
    return answer[name];
  };

  const isLease = (v) => isObject(v) && isText(v.id);
  const isRequest = (v) => isObject(v) && isText(v.id) && isText(v.state) && (v.state !== "granted" || isLease(v.lease));

  /** A request as the plugin sees it: a failure keeps its code and gets our text. */
  function requestOf(answer) {
    const { id, state, queuePosition, lease, error } = pick(answer, "request", isRequest);
    return {
      id,
      state,
      ...(Number.isInteger(queuePosition) ? { queuePosition } : {}),
      ...(state === "granted" ? { lease } : {}),
      ...(state === "failed" ? { error: failure(error?.code) } : {}),
    };
  }

  const failure = (raw) => {
    const code = safeCode(raw);
    return { code, message: code === "BAD_ANSWER" ? "The emulator pool could not give out an emulator." : explain(code) };
  };

  const leasePath = (id, rest = "") => `/v1/leases/${encodeURIComponent(id)}${rest}`;
  const requestPath = (id) => `/v1/lease-requests/${encodeURIComponent(id)}`;

  async function readExec(res) {
    let stdout = "";
    let stderr = "";
    for await (const { event, data } of serverEvents(res.body)) {
      if (!["output", "exit", "error"].includes(event)) continue;
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        throw new GatewayError(res.status, "BAD_ANSWER");
      }
      if (event === "error") throw new GatewayError(res.status, safeCode(message?.error?.code));
      if (event === "exit") return { exitCode: pick(message, "exitCode", Number.isInteger), stdout, stderr };
      const chunk = pick(message, "chunk", (v) => typeof v === "string");
      if (message.stream === "stderr") stderr += chunk;
      else stdout += chunk;
    }
    throw new GatewayError(res.status, "EXEC_INCOMPLETE");
  }

  return {
    /** The address the connector uses too. */
    url: base,

    /** Ask for an emulator. The same `runId` gives the same request again, so a lost answer is no loss. */
    async requestLease({ runId, android, ttlMs, label }, { signal } = {}) {
      const body = { platform: "android", os: android, ttlMs, runId, label };
      return requestOf(await call("POST", "/v1/lease-requests", { body, headers: { "Idempotency-Key": runId }, signal }));
    },

    /**
     * Is a request stored under this `runId`? Asked without making one that could
     * be granted: another wish under the id of a stored one is a conflict, and
     * this one is refused, because no emulator has such a version. The refusal is
     * stored too, so the id is good for no other request for 10 minutes.
     */
    async hasRequest(runId, { signal } = {}) {
      const body = { platform: "android", os: "0", noWait: true, runId };
      try {
        await call("POST", "/v1/lease-requests", { body, headers: { "Idempotency-Key": runId }, signal });
      } catch (e) {
        if (e.code === "IDEMPOTENCY_CONFLICT") return true;
        const unread = e.status === 0 || e.status === 429 || ["BAD_ANSWER", "UNAUTHENTICATED", "FORBIDDEN"].includes(e.code);
        // the gateway looks for the id before it refuses for a reason of its own
        const refused = e.status < 500 || ["NO_CAPACITY", "ADMISSION_FAILED"].includes(e.code);
        if (unread || !refused) throw e;
      }
      return false;
    },

    /** The request after its next change, or as it is after `waitS` seconds (the gateway allows 60). */
    async waitRequest(id, { waitS = 60, signal } = {}) {
      return requestOf(await call("GET", `${requestPath(id)}?wait=${waitS}`, { limitMs: waitS * 1000 + callMs, signal }));
    },

    async cancelRequest(id) {
      await call("DELETE", requestPath(id), { read: discard });
    },

    /** Leases of the whole instance; they have no `createdAt` and no `os`. */
    async leases({ signal } = {}) {
      return pick(await call("GET", "/v1/leases", { signal }), "leases", (v) => Array.isArray(v) && v.every(isLease));
    },

    async lease(id, { signal } = {}) {
      return pick(await call("GET", leasePath(id), { signal }), "lease", isLease);
    },

    /** @returns {Promise<string>} the new end of the lease, ISO time */
    async renew(id, ttlMs, { signal } = {}) {
      return pick(await call("POST", leasePath(id, "/renew"), { body: { ttlMs }, signal }), "expiresAt", isText);
    },

    async release(id) {
      await call("DELETE", leasePath(id), { read: discard });
    },

    /** @returns {Promise<string>} a new key to this one emulator */
    async handover(id, { signal } = {}) {
      return pick(await call("POST", leasePath(id, "/handovers"), { signal }), "secret", isText);
    },

    /** Run a tool against the lease's emulator on the pool's side. */
    async exec(id, { tool, args }, { signal } = {}) {
      return call("POST", leasePath(id, "/exec"), { body: { tool, args }, limitMs: execMs, signal, read: readExec });
    },

    /** Who the token is: `{ principal, name, role, via }`. */
    async identity({ signal, limitMs } = {}) {
      const answer = await call("GET", "/v1/identity", { signal, limitMs });
      pick(answer, "role", isText);
      return answer;
    },

    /** The Android versions of the pool: `{ versions, defaultVersion? }`. */
    async catalog({ signal, limitMs } = {}) {
      const platforms = pick(await call("GET", "/v1/catalog?platform=android", { signal, limitMs }), "platforms", Array.isArray);
      const android = platforms.find((p) => p?.platform === "android");
      if (!android) return { versions: [] };
      const versions = pick(android, "runtimes", (v) => Array.isArray(v) && v.every(isText));
      return { versions, ...(isText(android.defaultRuntime) ? { defaultVersion: android.defaultRuntime } : {}) };
    },
  };
}
