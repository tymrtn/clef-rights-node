import React from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientArtistAccess } from "./ClientArtistAccess";
import { AI_USAGE_KEYS } from "./RequestScope";

const client = { id: "client-1", name: "Mara Vale (fictional)", contactEmail: "mara@example.test" };
const root = "/v1/organizations/org-1/catalog/clients/client-1";
const titles: Record<string, string> = { "isrc:ZZDEM2600001": "Paper Skies" };
const empty = { clientId: "client-1", consentRequired: false, access: [] as unknown[], current: null as unknown, history: [] as unknown[] };
const active = { accessId: "access-1", email: "mara@example.test", grantedAt: "2026-11-03T10:00:00", revokedAt: null };
const invited = { accessId: "access-1", clientId: "client-1", email: "mara@example.test", consentRequired: true, sent: false,
  signInUrl: "https://console.example.test", policyConflicts: [] as unknown[] };

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
let view: ReactTestRenderer | undefined;
afterEach(() => { if (view) act(() => view!.unmount()); view = undefined; vi.unstubAllGlobals(); });
const textOf = (node: ReactTestInstance): string => node.children.map(child => typeof child === "string" ? child : textOf(child)).join("");
const button = (text: string) => view!.root.findAllByType("button").find(node => node.children.includes(text));
const byId = (id: string) => view!.root.findByProps({ id });
const valueIn = (node: ReactTestInstance, term: string) => textOf(node.findAllByType("dt").find(item => item.children.includes(term))!.parent!.findByType("dd"));
const invite = () => act(async () => { byId("artist-invite-client-1").props.onSubmit({ preventDefault() {} }); });

type Write = { method: string; url: string; body: unknown };
function serve(summary: () => unknown, write: (call: Write) => Response) {
  const writes: Write[] = [];
  let reads = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!init?.method || init.method === "GET") { reads += 1; return json(summary()); }
    const call = { method: init.method, url: String(url), body: JSON.parse(String(init.body)) };
    writes.push(call);
    return write(call);
  }));
  return { writes, reads: () => reads };
}
async function mount() {
  await act(async () => { view = create(<ClientArtistAccess sessionId="label-session" organizationId="org-1" client={client} workTitle={key => titles[key] || key} />); });
  expect(view!.root.findByProps({ id: "client-artist-access-client-1" }).findAllByType("form")).toHaveLength(0);
  await act(async () => { button("Artist access")!.props.onClick(); });
}

describe("inviting the artist behind a managed client", () => {
  it("invites the client's contact email with binding choices by default and shows what happened", async () => {
    let summary: unknown = empty;
    const { writes, reads } = serve(() => summary, () => {
      summary = { ...empty, consentRequired: true, access: [active] };
      return json({ ...invited, devLink: "https://console.example.test/login?token=dev",
        policyConflicts: [{ workKey: "isrc:ZZDEM2600001", uses: ["ai_grounded_generation", "ai_model_training"] }] }, 201);
    });
    await mount();
    expect(reads()).toBe(1);
    expect(textOf(byId("client-artist-access-client-1"))).toContain("No one has been invited for this client yet.");
    expect(textOf(byId("client-artist-access-client-1"))).not.toContain("The artist's choices are");
    expect(byId("artist-invite-email-client-1").props.value).toBe("mara@example.test");
    expect(byId("artist-invite-binding-client-1").props.checked).toBe(true);
    await invite();
    expect(writes).toEqual([{ method: "POST", url: `${root}/artist-access`, body: { email: "mara@example.test", consent_required: true } }]);
    const result = byId("artist-invite-result-client-1");
    expect(textOf(result)).toContain("mara@example.test can now see the works you manage for Mara Vale (fictional).");
    expect(textOf(result)).toContain("No invitation email went out because this node has no email delivery set up. Ask them to sign in at https://console.example.test with this address.");
    expect(result.findByType("a").props.href).toBe("https://console.example.test/login?token=dev");
    expect(textOf(result)).toContain("Paper Skies: Generation using licensed music, Model training");
    expect(reads()).toBe(2);
    expect(textOf(byId("artist-access-people-client-1"))).toContain("mara@example.test");
  });

  it("sends an edited address as guidance only and reports an undelivered invitation as an error", async () => {
    const deliveryError = "The invitation email could not be sent. Ask the artist to sign in at https://console.example.test.";
    const { writes } = serve(() => empty, () => json({ ...invited, email: "manager@example.test", consentRequired: false, deliveryError }, 201));
    await mount();
    act(() => byId("artist-invite-email-client-1").props.onChange({ target: { value: " manager@example.test " } }));
    act(() => byId("artist-invite-binding-client-1").props.onChange({ target: { checked: false } }));
    await invite();
    expect(writes[0].body).toEqual({ email: "manager@example.test", consent_required: false });
    expect(textOf(view!.root.findByProps({ role: "alert" }))).toBe(deliveryError);
    expect(textOf(byId("artist-invite-result-client-1"))).toContain("manager@example.test can now see the works you manage for Mara Vale (fictional).");
    expect(textOf(byId("artist-invite-result-client-1"))).not.toContain("No invitation email went out");
  });

  it("shows the node's reason when the person already has access", async () => {
    serve(() => ({ ...empty, access: [active] }), () => json({ detail: "This person already has access to this client" }, 409));
    await mount();
    await invite();
    expect(textOf(view!.root.findByProps({ role: "alert" }))).toBe("This person already has access to this client");
    expect(view!.root.findAllByProps({ id: "artist-invite-result-client-1" })).toHaveLength(0);
  });
});

describe("the consent summary", () => {
  const choices = Object.fromEntries(AI_USAGE_KEYS.map((key, index) => [key, index < 3 ? "allow" : index < 8 ? "ask" : "refuse"]));
  const current = { required: true, version: 2, choices, note: "Ask me about voice work.", recordedAt: "2026-11-01T09:00:00", statement: {} };
  const summary = { ...empty, consentRequired: true, current, history: [current],
    access: [active, { accessId: "access-0", email: "old-manager@example.test", grantedAt: "2026-10-01T10:00:00", revokedAt: "2026-10-20T10:00:00" }] };

  it("counts the current choices and revokes active access only with a reason", async () => {
    const { writes, reads } = serve(() => summary, () => json({ accessId: "access-1", revokedAt: "2026-11-03T11:00:00" }));
    await mount();
    const panel = byId("client-artist-access-client-1");
    expect(textOf(panel)).toContain("The artist's choices are binding.");
    expect(textOf(panel)).toContain("Version 2");
    expect(valueIn(panel, "Allow")).toBe("3");
    expect(valueIn(panel, "Ask each time")).toBe("5");
    expect(valueIn(panel, "Refuse")).toBe("2");
    expect(textOf(panel)).toContain("Artist's note: Ask me about voice work.");
    expect(textOf(byId("artist-access-people-client-1"))).toContain("old-manager@example.test");
    expect(view!.root.findAllByType("button").filter(node => node.children.includes("Revoke access"))).toHaveLength(1);
    expect(button("Revoke access")!.props.disabled).toBe(true);
    act(() => view!.root.findByProps({ "aria-label": "Reason for removing access for mara@example.test" }).props.onChange({ target: { value: " Contract ended " } }));
    await act(async () => { button("Revoke access")!.props.onClick(); });
    expect(writes).toEqual([{ method: "POST", url: `${root}/artist-access/access-1/revoke`, body: { reason: "Contract ended" } }]);
    expect(reads()).toBe(2);
    expect(textOf(view!.root.findByProps({ role: "status" }))).toContain("Access removed for mara@example.test.");
    await act(async () => { button("Artist access")!.props.onClick(); });
    await act(async () => { button("Artist access")!.props.onClick(); });
    expect(reads()).toBe(3);
  });

  it("says when the artist has not recorded choices, and switches binding choices to guidance with a reason", async () => {
    let required = true;
    const { writes } = serve(() => ({ ...empty, consentRequired: required, access: [active] }), () => {
      required = false;
      return json({ clientId: "client-1", consentRequired: false });
    });
    await mount();
    expect(textOf(byId("client-artist-access-client-1"))).toContain("The artist has not saved choices yet, so every AI use counts as Ask me each time.");
    expect(button("Treat choices as guidance")!.props.disabled).toBe(true);
    act(() => view!.root.findByProps({ "aria-label": "Reason for this change" }).props.onChange({ target: { value: "Advisory under the current contract" } }));
    await act(async () => { button("Treat choices as guidance")!.props.onClick(); });
    expect(writes).toEqual([{ method: "PUT", url: `${root}/consent-requirement`, body: { consent_required: false, reason: "Advisory under the current contract" } }]);
    expect(textOf(byId("client-artist-access-client-1"))).toContain("The artist's choices are guidance.");
    expect(button("Make choices binding")).toBeDefined();
  });
});
