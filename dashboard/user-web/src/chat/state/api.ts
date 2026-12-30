import { groupKey } from "./place";

/** Requests to the site's own server. The cookie goes along by itself; no script here can read it. */

/** A group's page has the key in its address for one, and asks where nothing but that is taken. */
const FROM = groupKey
  ? { base: "/api/group", headers: { Authorization: `Bearer ${groupKey}` } }
  : { base: "/api", headers: undefined };

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const OFFLINE = "You appear to be offline.";

let signedOut = () => {};
/** What to do when the server no longer knows this browser. */
export const whenSignedOut = (act: () => void) => {
  signedOut = act;
};

const TRIES = 3;
const LONGEST_WAIT_S = 15;
const TOO_MANY = 429;

/** Asked too often, a question waits as long as it is told to and is asked again. */
async function ask(url: string, init?: RequestInit): Promise<Response> {
  for (let tries = 1; ; tries++) {
    const res = await fetch(url, init ?? { headers: FROM.headers });
    if (res.status !== TOO_MANY || init || tries === TRIES) return res;
    const wait = Number(res.headers.get("retry-after")) || tries * 2;
    await new Promise((go) => setTimeout(go, Math.min(wait, LONGEST_WAIT_S) * 1_000));
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    // A file has an address of its own; everything else is under /api.
    res = await ask(path.startsWith("/files/") ? path : `${FROM.base}${path}`, init);
  } catch {
    throw new ApiError(OFFLINE, 0);
  }
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (res.status === 401) signedOut();
  if (!res.ok) throw new ApiError(body.error ?? "Something went wrong.", res.status);
  return body as T;
}

export const get = <T>(path: string) => request<T>(path);

export const post = <T>(path: string, json: unknown = {}) =>
  request<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(json),
  });

/** Send a file, with progress from 0 to 1. `fetch` cannot report how much has gone up. */
export function upload<T>(
  file: File,
  onProgress: (part: number) => void,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/uploads");
    xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.responseType = "json";
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      const body = (xhr.response ?? {}) as { error?: string };
      if (xhr.status === 401) signedOut();
      if (xhr.status === 200) resolve(body as T);
      else reject(new ApiError(body.error ?? "It could not be uploaded.", xhr.status));
    };
    xhr.onerror = () => reject(new ApiError(OFFLINE, 0));
    xhr.onabort = () => reject(new ApiError("Canceled.", 0));
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}
