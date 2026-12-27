import type { NodeReadiness, OrganizationOnboardingStatus } from "../types/rights";

export async function checkedJson<T = any>(response: Response, operation: string): Promise<T> {
  const text = await response.text();
  let body: any = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      if (response.ok) throw new Error(`${operation} returned invalid JSON (${response.status})`);
    }
  }
  if (!response.ok) {
    const detail = typeof body?.detail === "string" ? body.detail : body?.error || "";
    throw new Error(`${operation} failed (${response.status})${detail ? `: ${detail}` : ""}`);
  }
  if (body === null) throw new Error(`${operation} returned an empty response (${response.status})`);
  return body as T;
}

function sessionHeaders(sessionId: string): HeadersInit {
  return { "X-Session-Id": sessionId };
}

/** A refused request: its message is the node's own wording, and `detail` keeps any structured fields. */
export class RequestError extends Error {
  status: number;
  detail: unknown;
  constructor(status: number, message: string, detail: unknown) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

export async function sessionRequest<T>(apiBase: string, sessionId: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const hasBody = init.body !== undefined;
  const response = await fetch(`${apiBase.replace(/\/$/, "")}${path}`, {
    method: init.method || (hasBody ? "POST" : "GET"),
    headers: { "X-Session-Id": sessionId, ...(hasBody ? { "Content-Type": "application/json" } : {}) },
    ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    if (response.ok) throw new Error(`The node returned invalid JSON (${response.status}).`);
  }
  if (!response.ok) {
    const detail = body?.detail;
    const message = typeof detail === "string" ? detail : typeof detail?.message === "string" ? detail.message : `Request failed (${response.status})`;
    throw new RequestError(response.status, message, detail);
  }
  if (body === null) throw new Error(`The node returned an empty response (${response.status}).`);
  return body as T;
}

export async function getNodeReadiness(apiBase: string, sessionId: string): Promise<NodeReadiness> {
  const response = await fetch(`${apiBase}/v1/node/readiness`, {
    headers: sessionHeaders(sessionId),
  });
  return checkedJson<NodeReadiness>(response, "Load node readiness");
}

export async function getOrganizationOnboardingStatus(
  apiBase: string,
  sessionId: string,
  organizationId: string,
): Promise<OrganizationOnboardingStatus> {
  const response = await fetch(
    `${apiBase}/v1/organizations/${encodeURIComponent(organizationId)}/onboarding-status`,
    { headers: sessionHeaders(sessionId) },
  );
  return checkedJson<OrganizationOnboardingStatus>(response, "Load organization onboarding");
}
