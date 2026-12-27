import React from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtistWorks } from "./ArtistWorks";
import { AI_USAGE_KEYS } from "./RequestScope";

const access = { accessId: "access-1", orgId: "org-1", orgName: "Example Records", clientId: "client-1", clientName: "Mara Vale (fictional)", consentRequired: true };
const allAsk = Object.fromEntries(AI_USAGE_KEYS.map(key => [key, "ask"]));
const allBlocked = Object.fromEntries(AI_USAGE_KEYS.map(key => [key, "blocked"]));
const works = [
  { workKey: "isrc:ZZDEM2600001", title: "Paper Skies", itemType: "recording", isrc: "ZZDEM2600001", iswc: null, artist: "Mara Vale (fictional)",
    policy: { version: 4, usage: { ...allBlocked, ai_grounded_generation: "requires_approval", ai_synthetic_voice: null } } },
  { workKey: "isrc:ZZDEM2600002", title: "Low Tide", itemType: "recording", isrc: "ZZDEM2600002", iswc: null, artist: "Mara Vale (fictional)", policy: null },
];
const pending = { id: "permission-1", workKey: "isrc:ZZDEM2600001", intendedUsage: "ai_grounded_generation", status: "pending", territory: "US",
  termStart: "2026-12-01", termEnd: "2027-11-30", requestedAt: "2026-11-02T10:00:00", requester: "Licensed Model Lab (fictional)",
  myDecision: null as string | null, needsMyDecision: true };
const granted = { ...pending, id: "permission-2", intendedUsage: "ai_model_training", status: "approved", needsMyDecision: false };
const consent = { required: true, version: 2, choices: { ...allAsk, ai_model_training: "allow" }, note: "Ask me about voice work.",
  recordedAt: "2026-11-01T09:00:00", statement: {} };
const clientView = (overrides: Record<string, unknown> = {}) => ({
  client: { id: "client-1", name: "Mara Vale (fictional)", orgId: "org-1", orgName: "Example Records" },
  consent, works, requests: [pending, granted], ...overrides });

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
let view: ReactTestRenderer | undefined;
afterEach(() => { if (view) act(() => view!.unmount()); view = undefined; vi.unstubAllGlobals(); });
const textOf = (node: ReactTestInstance): string => node.children.map(child => typeof child === "string" ? child : textOf(child)).join("");
const rendered = () => JSON.stringify(view!.toJSON());
const hasClass = (node: ReactTestInstance, name: string) => typeof node.props.className === "string" && node.props.className.split(" ").includes(name);
const choice = (use: string, value: string) => view!.root.findByProps({ name: `artist-choice-${use}`, value });
const buttonIn = (node: ReactTestInstance, text: string) => node.findAllByType("button").find(item => item.children.includes(text));
const work = (title: string) => view!.root.findAll(node => node.type === "article" && hasClass(node, "artist-work")
  && node.findAllByType("h3").some(heading => heading.children.includes(title)))[0];
const valueIn = (node: ReactTestInstance, term: string) => textOf(node.findAllByType("dt").find(item => item.children.includes(term))!.parent!.findByType("dd"));
const request = (id: string) => view!.root.findByProps({ id: `artist-request-${id}` });
const submit = () => act(async () => { view!.root.findByType("form").props.onSubmit({ preventDefault() {} }); });

function serve(handler: (url: string, init?: RequestInit) => Response) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => handler(String(url), init)));
}
async function mount(shared = [access]) {
  await act(async () => { view = create(<ArtistWorks sessionId="artist-session" access={shared} />); });
}

describe("the artist's own works", () => {
  it("names the label, says the choices are binding, and shows each work's policy for every AI use", async () => {
    serve(() => json(clientView()));
    await mount();
    expect(rendered()).toContain("Example Records invited you to see your works and say what you agree to for each AI use.");
    expect(rendered()).toContain("Example Records treats your choices as binding.");
    expect(valueIn(work("Paper Skies"), "Generation using licensed music")).toBe("Reviewer approval");
    expect(valueIn(work("Paper Skies"), "Model training")).toBe("Blocked");
    expect(valueIn(work("Paper Skies"), "Synthetic voices")).toBe("Not listed, so blocked");
    expect(work("Paper Skies").findAllByType("dt")).toHaveLength(AI_USAGE_KEYS.length);
    expect(textOf(work("Low Tide"))).toContain("Example Records has not published a policy for this work yet.");
  });

  it("lets the artist download the signed record of their saved choices", async () => {
    const signed = { payload: { schemaVersion: "clef.artist-consent.v1", version: 2 }, proof: { keyId: "ed25519:example" } };
    serve(() => json(clientView({ consent: { ...consent, statement: signed } })));
    const blobs: Blob[] = [];
    const downloads: string[] = [];
    vi.stubGlobal("URL", { createObjectURL: (blob: Blob) => { blobs.push(blob); return "blob:signed"; }, revokeObjectURL: () => {} });
    vi.stubGlobal("document", { body: { append() {} }, createElement: () => ({ href: "", download: "",
      click() { downloads.push(this.download); }, remove() {} }) });
    await mount();
    await act(async () => { buttonIn(view!.root, "Download your signed choices")!.props.onClick(); });
    expect(downloads).toEqual(["clef-artist-consent-client-1-v2.json"]);
    expect(JSON.parse(await blobs[0].text())).toEqual(signed);
  });

  it("offers no signed record before the artist has saved any choices", async () => {
    serve(() => json(clientView({ consent: { ...consent, version: 0, statement: null, recordedAt: null } })));
    await mount();
    expect(buttonIn(view!.root, "Download your signed choices")).toBeUndefined();
  });

  it("shows why the works could not be loaded", async () => {
    serve(() => json({ detail: "No client with this ID is shared with your account" }, 404));
    await mount();
    expect(textOf(view!.root.findByProps({ role: "alert" }))).toBe("No client with this ID is shared with your account");
  });

  it("lets an artist with several shared catalogs choose which one to review", async () => {
    const other = { ...access, accessId: "access-2", orgId: "org-2", orgName: "North Publishing", clientId: "client-2", clientName: "Mara Vale songs (fictional)", consentRequired: false };
    const urls: string[] = [];
    serve(url => {
      urls.push(url);
      return json(url.endsWith("/client-2") ? clientView({ client: { id: "client-2", name: other.clientName, orgId: "org-2", orgName: "North Publishing" },
        consent: { ...consent, required: false }, requests: [] }) : clientView());
    });
    await mount([access, other]);
    const select = view!.root.findByProps({ id: "artist-client" });
    expect(select.findAllByType("option").map(option => option.children.join(""))).toEqual(
      ["Example Records · Mara Vale (fictional)", "North Publishing · Mara Vale songs (fictional)"]);
    await act(async () => { select.props.onChange({ target: { value: "client-2" } }); });
    expect(urls).toEqual(["/v1/artist/clients/client-1", "/v1/artist/clients/client-2"]);
    expect(rendered()).toContain("North Publishing invited you to see your works and say what you agree to for each AI use.");
    expect(rendered()).toContain("North Publishing treats your choices as guidance.");
    expect(rendered()).toContain("North Publishing decides these requests and sees your choices as guidance.");
  });
});

describe("recording AI choices", () => {
  it("saves a choice for all ten uses against the loaded version, then explains what the label will review", async () => {
    const writes: { url: string; body: unknown }[] = [];
    let reads = 0;
    serve((url, init) => {
      if (init?.method === "PUT") {
        writes.push({ url, body: JSON.parse(String(init.body)) });
        return json({ version: 3, choices: {}, statement: {}, flaggedGrants: ["permission-2"],
          policyConflicts: [{ workKey: "isrc:ZZDEM2600001", uses: ["ai_model_training", "ai_synthetic_voice"] }] });
      }
      reads += 1;
      return json(reads === 1 ? clientView() : clientView({ consent: { ...consent, version: 3 } }));
    });
    await mount();
    expect(choice("ai_model_training", "allow").props.checked).toBe(true);
    const legends = view!.root.findAllByType("fieldset").map(fieldset => textOf(fieldset.findByType("legend")));
    expect(legends).toHaveLength(AI_USAGE_KEYS.length);
    expect(legends[0]).toBe("Model training");
    act(() => choice("ai_model_training", "refuse").props.onChange());
    act(() => choice("ai_synthetic_voice", "refuse").props.onChange());
    act(() => view!.root.findByProps({ id: "artist-consent-note" }).props.onChange({ target: { value: "  No voice clones.  " } }));
    await submit();
    expect(writes).toEqual([{ url: "/v1/artist/clients/client-1/consent", body: {
      choices: { ...allAsk, ai_model_training: "refuse", ai_synthetic_voice: "refuse" }, note: "No voice clones.", expected_version: 2 } }]);
    expect(reads).toBe(2);
    const status = textOf(view!.root.findByProps({ id: "artist-consent-status" }));
    expect(status).toContain("Saved. Your choices are now version 3.");
    expect(status).toContain("Paper Skies · Model training · Licensed Model Lab (fictional)");
    expect(status).toContain("Paper Skies: Model training, Synthetic voices");
  });

  it("reloads the latest choices when they changed after the page loaded, and saves against that version", async () => {
    const versions: number[] = [];
    let reads = 0;
    serve((_url, init) => {
      if (init?.method === "PUT") {
        versions.push(JSON.parse(String(init.body)).expected_version);
        return versions.length === 1 ? json({ detail: { message: "Your choices changed since this page loaded", currentVersion: 3 } }, 409)
          : json({ version: 4, choices: {}, statement: {}, flaggedGrants: [], policyConflicts: [] });
      }
      reads += 1;
      return json(reads === 1 ? clientView() : clientView({ consent: { ...consent, version: 3, choices: { ...allAsk, ai_lyric_generation: "refuse" } } }));
    });
    await mount();
    act(() => choice("ai_model_training", "refuse").props.onChange());
    await submit();
    expect(reads).toBe(2);
    expect(choice("ai_model_training", "ask").props.checked).toBe(true);
    expect(choice("ai_lyric_generation", "refuse").props.checked).toBe(true);
    expect(textOf(view!.root.findByProps({ role: "alert" }))).toBe(
      "These choices changed after this page loaded. The form now shows the latest version (version 3). Review it and save again.");
    expect(rendered()).not.toContain("Saved. Your choices");
    await submit();
    expect(versions).toEqual([2, 3]);
    expect(textOf(view!.root.findByProps({ id: "artist-consent-status" }))).toContain("Saved. Your choices are now version 4.");
  });
});

describe("answering requests", () => {
  it("asks for an answer only where a request waits for the artist, and records it with a note", async () => {
    const writes: { url: string; body: unknown }[] = [];
    let reads = 0;
    serve((url, init) => {
      if (init?.method === "POST") {
        writes.push({ url, body: JSON.parse(String(init.body)) });
        return json({ permissionRequestId: "permission-1", decision: "declined", statement: {} }, 201);
      }
      reads += 1;
      return json(reads === 1 ? clientView() : clientView({ requests: [{ ...pending, myDecision: "declined", needsMyDecision: false }, granted] }));
    });
    await mount();
    expect(textOf(request("permission-1"))).toContain("Licensed Model Lab (fictional)");
    expect(textOf(request("permission-1"))).toContain("2026-12-01 to 2027-11-30");
    expect(valueIn(request("permission-1"), "Use")).toBe("Generation using licensed music");
    expect(buttonIn(request("permission-2"), "Approve")).toBeUndefined();
    act(() => request("permission-1").findByType("textarea").props.onChange({ target: { value: " Not for this campaign. " } }));
    await act(async () => { buttonIn(request("permission-1"), "Decline")!.props.onClick(); });
    expect(writes).toEqual([{ url: "/v1/artist/clients/client-1/permission-requests/permission-1/decision",
      body: { decision: "declined", note: "Not for this campaign." } }]);
    expect(reads).toBe(2);
    expect(textOf(request("permission-1"))).toContain("You declined this request.");
    expect(buttonIn(request("permission-1"), "Approve")).toBeUndefined();
    expect(textOf(view!.root.findByProps({ id: "artist-requests-status" }))).toContain("You declined the request for Paper Skies");
  });

  it("keeps unsaved choices when the artist answers a request", async () => {
    const versions: number[] = [];
    let reads = 0;
    serve((_url, init) => {
      if (init?.method === "POST") return json({ permissionRequestId: "permission-1", decision: "approved", statement: {} }, 201);
      if (init?.method === "PUT") {
        versions.push(JSON.parse(String(init.body)).expected_version);
        return json({ version: 3, choices: {}, statement: {}, flaggedGrants: [], policyConflicts: [] });
      }
      reads += 1;
      return json(reads === 1 ? clientView() : clientView({ requests: [{ ...pending, myDecision: "approved", needsMyDecision: false }, granted] }));
    });
    await mount();
    act(() => choice("ai_lyric_analysis", "refuse").props.onChange());
    await act(async () => { buttonIn(request("permission-1"), "Approve")!.props.onClick(); });
    expect(reads).toBe(2);
    expect(textOf(request("permission-1"))).toContain("You approved this request.");
    expect(choice("ai_lyric_analysis", "refuse").props.checked).toBe(true);
    await submit();
    expect(versions).toEqual([2]);
  });

  it("shows why an answer was refused and refreshes the request", async () => {
    let reads = 0;
    serve((_url, init) => {
      if (init?.method === "POST") return json({ detail: "You already answered this request" }, 409);
      reads += 1;
      return json(reads === 1 ? clientView() : clientView({ requests: [{ ...pending, myDecision: "approved", needsMyDecision: false }, granted] }));
    });
    await mount();
    await act(async () => { buttonIn(request("permission-1"), "Approve")!.props.onClick(); });
    expect(textOf(view!.root.findByProps({ role: "alert" }))).toContain("You already answered this request");
    expect(reads).toBe(2);
    expect(textOf(request("permission-1"))).toContain("You approved this request.");
  });
});
