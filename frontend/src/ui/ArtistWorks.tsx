import React from "react";
import { RequestError, sessionRequest } from "../utils/http";
import { label } from "./ConnectedCatalogs";
import { AI_USAGE_KEYS } from "./RequestScope";

export type ArtistAccess = { accessId: string; orgId: string; orgName: string; clientId: string; clientName: string; consentRequired: boolean };
type Consent = { required: boolean; version: number; choices: Record<string, string>; note: string | null; recordedAt: string | null;
  statement: unknown };
type Work = { workKey: string; title: string; itemType: string; isrc: string | null; iswc: string | null; artist: string | null;
  policy: { version: number; usage: Record<string, string | null> } | null };
type ArtistScope = { inputAssets?: string[]; modelScope?: string; sourceDurationSeconds?: number; outputDurationSeconds?: number;
  sourceRetentionDays?: number; embeddingRetentionDays?: number; lyricCharacters?: number; acceptedSafeguards?: string[] };
type WorkRequest = { id: string; workKey: string; aiUse?: ArtistScope; intendedUsage: string; status: string; territory: string; termStart: string | null;
  termEnd: string | null; requester: string | null; myDecision: "approved" | "declined" | null; needsMyDecision: boolean };
type ClientView = { client: { id: string; name: string; orgId: string; orgName: string }; consent: Consent; works: Work[]; requests: WorkRequest[] };
type SavedConsent = { version: number; flaggedGrants: string[]; policyConflicts: { workKey: string; uses: string[] }[] };

const CHOICES = [["allow", "Allow"], ["ask", "Ask me each time"], ["refuse", "Refuse"]] as const;
const ITEM_TYPES: Record<string, string> = { recording: "Recording", work: "Composition" };
const REQUEST_STATUS: Record<string, string> = { pending: "Waiting for a decision", approved: "Approved", rejected: "Declined",
  expired: "Expired", revoked: "Revoked", disputed: "Disputed", corrected: "Corrected" };

const errorText = (caught: unknown) => caught instanceof Error ? caught.message : "Please try again.";
// The node evaluates a use the policy does not list as blocked.
const policyState = (state: string | null | undefined) => state ? label(state) : "Not listed, so blocked";
const requestTone = (status: string) => status === "approved" ? "bg-emerald-100 text-emerald-800" : status === "pending" ? "bg-amber-100 text-amber-800" : "bg-slate-100 text-slate-700";

function downloadSigned(statement: unknown, filename: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(statement, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  try { link.click(); }
  finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

function termText(start: string | null, end: string | null) {
  if (start && end) return `${start} to ${end}`;
  if (start) return `From ${start}`;
  if (end) return `Until ${end}`;
  return "Not stated";
}

export function ArtistWorks({ apiBase = "", sessionId, access }: { apiBase?: string; sessionId: string; access: ArtistAccess[] }) {
  const [clientId, setClientId] = React.useState(access[0]?.clientId || "");
  const selected = access.find(item => item.clientId === clientId) || access[0];
  const selectedId = selected?.clientId || "";
  const [view, setView] = React.useState<ClientView | null>(null);
  const [loadError, setLoadError] = React.useState("");
  const [choices, setChoices] = React.useState<Record<string, string>>({});
  const [note, setNote] = React.useState("");
  const [formVersion, setFormVersion] = React.useState(0);
  const [saved, setSaved] = React.useState<SavedConsent | null>(null);
  const [saveStatus, setSaveStatus] = React.useState("");
  const [saveError, setSaveError] = React.useState("");
  const [answerNotes, setAnswerNotes] = React.useState<Record<string, string>>({});
  const [answerStatus, setAnswerStatus] = React.useState("");
  const [answerError, setAnswerError] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const busyRef = React.useRef(false);
  const generation = React.useRef(0);
  const path = `/v1/artist/clients/${encodeURIComponent(selectedId)}`;

  // Answering a request refreshes the page without resetting choices the artist has not saved yet.
  const load = React.useCallback(async (current: number, resetForm = true) => {
    const data = await sessionRequest<ClientView>(apiBase, sessionId, path);
    if (current !== generation.current) return null;
    setView(data); setLoadError("");
    if (resetForm) { setChoices({ ...data.consent.choices }); setNote(data.consent.note || ""); setFormVersion(data.consent.version); }
    return data;
  }, [apiBase, sessionId, path]);

  React.useEffect(() => {
    const current = ++generation.current;
    setView(null); setLoadError(""); setSaved(null); setSaveStatus(""); setSaveError("");
    setAnswerNotes({}); setAnswerStatus(""); setAnswerError("");
    if (selectedId) void load(current).catch(caught => { if (current === generation.current) setLoadError(errorText(caught)); });
    return () => { generation.current += 1; };
  }, [selectedId, load]);

  async function hold(action: (current: number) => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true);
    try { await action(generation.current); }
    finally { busyRef.current = false; setBusy(false); }
  }

  function refreshAfterWrite(current: number, written?: string, resetForm = true) {
    return load(current, resetForm).catch(caught => {
      if (current === generation.current) setView(null);
      if (current === generation.current) setLoadError(`${written ? `${written} ` : ""}This page could not refresh: ${errorText(caught)}`);
    });
  }

  if (!selected) return <section id="artist-works" className="artist-works rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
    <p className="text-sm text-slate-600">No works are shared with this account.</p></section>;

  const orgName = view?.client.orgName || selected.orgName;
  const clientName = view?.client.name || selected.clientName;
  const required = Boolean(view?.consent.required);
  const complete = AI_USAGE_KEYS.every(key => CHOICES.some(([value]) => value === choices[key]));
  const titleFor = (workKey: string) => view?.works.find(item => item.workKey === workKey)?.title || workKey;
  const describeRequest = (id: string) => {
    const row = view?.requests.find(item => item.id === id);
    return row ? [titleFor(row.workKey), label(row.intendedUsage), row.requester].filter(Boolean).join(" · ") : id;
  };

  function save(event: React.FormEvent) {
    event.preventDefault();
    if (!view || !complete) return;
    const body = { choices: Object.fromEntries(AI_USAGE_KEYS.map(key => [key, choices[key]])),
      ...(note.trim() ? { note: note.trim() } : {}), expected_version: formVersion };
    void hold(async current => {
      setSaved(null); setSaveError(""); setSaveStatus("Saving your choices…");
      let result: SavedConsent;
      try {
        result = await sessionRequest<SavedConsent>(apiBase, sessionId, `${path}/consent`, { method: "PUT", body });
      } catch (caught) {
        if (current !== generation.current) return;
        setSaveStatus("");
        if (!(caught instanceof RequestError && caught.status === 409)) { setSaveError(errorText(caught)); return; }
        try {
          const latest = await load(current);
          if (latest) setSaveError(`These choices changed after this page loaded. The form now shows the latest version (version ${latest.consent.version}). Review it and save again.`);
        } catch (reload) {
          if (current === generation.current) setView(null);
          if (current === generation.current) setSaveError(`These choices changed after this page loaded, and the latest version could not be loaded: ${errorText(reload)}`);
        }
        return;
      }
      if (current !== generation.current) return;
      setSaved(result); setSaveStatus(`Saved. Your choices are now version ${result.version}.`);
      await refreshAfterWrite(current, "Your choices were saved.");
    });
  }

  function answer(request: WorkRequest, decision: "approved" | "declined") {
    const subject = `${titleFor(request.workKey)} (${label(request.intendedUsage)})`;
    const answerNote = (answerNotes[request.id] || "").trim();
    void hold(async current => {
      setAnswerStatus(""); setAnswerError("");
      try {
        await sessionRequest(apiBase, sessionId, `${path}/permission-requests/${encodeURIComponent(request.id)}/decision`,
          { method: "POST", body: { decision, ...(answerNote ? { note: answerNote } : {}) } });
      } catch (caught) {
        if (current !== generation.current) return;
        setAnswerError(`Your answer for ${subject} was not recorded: ${errorText(caught)}`);
        // A refusal means the request changed, so show its current state.
        if (caught instanceof RequestError && caught.status === 409) await refreshAfterWrite(current, undefined, false);
        return;
      }
      if (current !== generation.current) return;
      setAnswerNotes(notes => ({ ...notes, [request.id]: "" }));
      setAnswerStatus(decision === "approved" ? `You approved the request for ${subject}. ${orgName} still makes the final decision.`
        : `You declined the request for ${subject}. While your choices are binding, ${orgName} cannot grant it.`);
      await refreshAfterWrite(current, "Your answer was recorded.", false);
    });
  }

  const flagged = saved?.flaggedGrants.length || 0;
  const conflicts = saved?.policyConflicts.length || 0;
  return <div id="artist-works" className="artist-works space-y-6">
    <section id="artist-works-intro" className="artist-works-intro rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      {access.length > 1 && <div className="mb-5">
        <label htmlFor="artist-client" className="block text-sm font-medium text-slate-800">Works shared with you</label>
        <select id="artist-client" value={selectedId} disabled={busy} onChange={event => setClientId(event.target.value)} className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 sm:w-auto">
          {access.map(item => <option key={item.clientId} value={item.clientId}>{`${item.orgName} · ${item.clientName}`}</option>)}
        </select>
      </div>}
      <h1 className="text-2xl font-semibold text-slate-950">{`Your works with ${orgName}`}</h1>
      <p className="mt-2 max-w-2xl text-sm text-slate-600">{`${orgName} invited you to see your works and say what you agree to for each AI use.`}</p>
      {view && <p className={`artist-works-binding mt-4 max-w-2xl rounded-xl border p-4 text-sm ${required ? "border-blue-200 bg-blue-50 text-blue-950" : "border-slate-200 bg-slate-50 text-slate-700"}`}>
        {required ? `${orgName} treats your choices as binding. A use you refuse is blocked, and a request for a use you set to Ask me each time waits for your answer before it can be granted.`
          : `${orgName} treats your choices as guidance. They see what you choose and decide each request themselves.`}</p>}
    </section>
    {loadError && <p className="rounded-xl bg-red-50 p-3 text-sm text-red-800"><span role="alert">{loadError}</span> <button type="button" disabled={busy} onClick={() => void hold(async current => { await refreshAfterWrite(current); })}>Reload works</button></p>}
    {!view && !loadError && <p className="text-sm text-slate-500">Loading your works…</p>}
    {view && <>
      <section id="artist-works-list" aria-labelledby="artist-works-list-title" className="artist-works-list rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 id="artist-works-list-title" className="text-lg font-semibold text-slate-950">Your works</h2>
        <p className="mt-1 text-sm text-slate-600">{view.works.length
          ? `These are the works ${orgName} manages for ${clientName}, with what its current policy says about every AI use.`
          : `${orgName} has not assigned any works to ${clientName} yet.`}</p>
        {view.works.length > 0 && <div className="mt-5 grid gap-3 lg:grid-cols-2">{view.works.map(item => <article key={item.workKey} className="artist-work rounded-xl border border-slate-200 p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 className="font-medium text-slate-950">{item.title}</h3>
              <p className="mt-1 text-sm text-slate-600">{[item.artist, ITEM_TYPES[item.itemType] || item.itemType].filter(Boolean).join(" · ")}</p>
              <p className="mt-1 break-all font-mono text-xs text-slate-500">{[item.isrc && `ISRC ${item.isrc}`, item.iswc && `ISWC ${item.iswc}`].filter(Boolean).join(" · ") || item.workKey}</p>
            </div>
            {item.policy && <span className="shrink-0 rounded-full bg-slate-100 px-2 py-1 text-xs font-medium text-slate-700">{`Policy v${item.policy.version}`}</span>}
          </div>
          {item.policy ? <dl className="artist-work-policy mt-3 grid gap-x-6 text-sm sm:grid-cols-2">{AI_USAGE_KEYS.map(key => <div key={key} className="flex items-baseline justify-between gap-3 border-b border-slate-100 py-1.5">
            <dt className="text-slate-600">{label(key)}</dt><dd className="text-right font-medium text-slate-900">{policyState(item.policy?.usage[key])}</dd></div>)}</dl>
            : <p className="mt-3 text-sm text-slate-600">{`${orgName} has not published a policy for this work yet.`}</p>}
        </article>)}</div>}
      </section>

      <form id="artist-consent" aria-labelledby="artist-consent-title" onSubmit={save} className="artist-consent rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 id="artist-consent-title" className="text-lg font-semibold text-slate-950">Your choices for AI uses</h2>
        <p className="mt-1 text-sm text-slate-600">{view.consent.version
          ? `Version ${view.consent.version}, saved ${view.consent.recordedAt ? new Date(view.consent.recordedAt).toLocaleDateString() : "earlier"}. Saving again records a new version.`
          : "You have not saved any choices yet, so every use is set to Ask me each time."}</p>
        {view.consent.version > 0 && view.consent.statement != null && <button type="button" className="mt-2 text-sm font-medium text-blue-700 underline"
          onClick={() => downloadSigned(view.consent.statement, `clef-artist-consent-${view.client.id.replace(/[^a-zA-Z0-9_-]/g, "_")}-v${view.consent.version}.json`)}>
          Download your signed choices</button>}
        <div className="mt-5 grid gap-3 md:grid-cols-2">{AI_USAGE_KEYS.map(key => <fieldset key={key} className="artist-consent-use rounded-xl border border-slate-200 p-4">
          <legend className="px-1 text-sm font-medium text-slate-900">{label(key)}</legend>
          <div className="mt-1 flex flex-wrap gap-x-5 gap-y-2">{CHOICES.map(([value, text]) => <label key={value} htmlFor={`artist-choice-${key}-${value}`} className="flex items-center gap-2 text-sm text-slate-700">
            <input id={`artist-choice-${key}-${value}`} type="radio" name={`artist-choice-${key}`} value={value} checked={choices[key] === value} disabled={busy}
              onChange={() => setChoices(current => ({ ...current, [key]: value }))} />{text}</label>)}</div>
        </fieldset>)}</div>
        <label htmlFor="artist-consent-note" className="mt-5 block text-sm font-medium text-slate-800">{`Note for ${orgName} (optional)`}</label>
        <textarea id="artist-consent-note" value={note} maxLength={2000} disabled={busy} onChange={event => setNote(event.target.value)} className="mt-1 min-h-20 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" />
        {!complete && <p className="mt-3 text-sm text-amber-800">Choose an answer for every use before saving.</p>}
        <button type="submit" disabled={busy || !complete} className="mt-4 rounded-xl bg-blue-700 px-5 py-2.5 font-medium text-white disabled:opacity-40">Save choices</button>
        <div id="artist-consent-status" role="status" aria-live="polite" className="mt-4 space-y-3 text-sm text-slate-700">
          {saveStatus && <p className="font-medium text-slate-900">{saveStatus}</p>}
          {saved && flagged > 0 && <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-950">
            <p>{flagged === 1 ? `${orgName} already approved a request for a use you changed. The grant stays in place until ${orgName} reviews it.`
              : `${orgName} already approved ${flagged} requests for uses you changed. Each grant stays in place until ${orgName} reviews it.`}</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">{saved.flaggedGrants.map(id => <li key={id}>{describeRequest(id)}</li>)}</ul>
          </div>}
          {saved && conflicts > 0 && <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-950">
            <p>{`${conflicts === 1 ? "This work's policy still allows" : "These works' policies still allow"} uses you refused or want to be asked about. ${orgName} will review ${conflicts === 1 ? "it" : "them"}, and your choices apply to every request in the meantime.`}</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">{saved.policyConflicts.map(conflict => <li key={conflict.workKey}>{`${titleFor(conflict.workKey)}: ${conflict.uses.map(label).join(", ")}`}</li>)}</ul>
          </div>}
        </div>
        {saveError && <p role="alert" className="mt-3 rounded-xl bg-red-50 p-3 text-sm text-red-800">{saveError}</p>}
      </form>

      <section id="artist-requests" aria-labelledby="artist-requests-title" className="artist-requests rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 id="artist-requests-title" className="text-lg font-semibold text-slate-950">Requests for your works</h2>
        <p className="mt-1 text-sm text-slate-600">{required ? `When a request is for a use you set to Ask me each time, ${orgName} waits for your answer before granting it.`
          : `${orgName} decides these requests and sees your choices as guidance.`}</p>
        <div id="artist-requests-status" role="status" aria-live="polite" className="mt-3 text-sm font-medium text-slate-900">{answerStatus}</div>
        {answerError && <p role="alert" className="mt-3 rounded-xl bg-red-50 p-3 text-sm text-red-800">{answerError}</p>}
        {!view.requests.length && <p className="mt-4 text-sm text-slate-500">No one has asked to use these works yet.</p>}
        {view.requests.length > 0 && <div className="mt-4 space-y-3">{view.requests.map(item => <article key={item.id} id={`artist-request-${item.id}`} aria-labelledby={`artist-request-title-${item.id}`} className="artist-request rounded-xl border border-slate-200 p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h3 id={`artist-request-title-${item.id}`} className="font-medium text-slate-950">{titleFor(item.workKey)}</h3>
            <span className={`rounded-full px-2 py-1 text-xs font-medium ${requestTone(item.status)}`}>{REQUEST_STATUS[item.status] || item.status.replace(/_/g, " ")}</span>
          </div>
          <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
            <div><dt className="text-slate-500">Catalog identifier</dt><dd className="break-all">{item.workKey}</dd></div>
            <div><dt className="text-slate-500">Request</dt><dd className="break-all">{item.id}</dd></div>
            <div><dt className="text-slate-500">Use</dt><dd className="text-slate-900">{label(item.intendedUsage)}</dd></div>
            <div><dt className="text-slate-500">Requested by</dt><dd className="text-slate-900">{item.requester || "Not named"}</dd></div>
            <div><dt className="text-slate-500">Term</dt><dd className="text-slate-900">{termText(item.termStart, item.termEnd)}</dd></div>
            <div><dt className="text-slate-500">Territory</dt><dd className="text-slate-900">{item.territory}</dd></div>
            {item.aiUse && <>
              <div><dt className="text-slate-500">Inputs</dt><dd>{item.aiUse.inputAssets?.map(label).join(", ") || "Not declared"}</dd></div>
              <div><dt className="text-slate-500">Model</dt><dd>{item.aiUse.modelScope ? label(item.aiUse.modelScope) : "Not declared"}</dd></div>
              <div><dt className="text-slate-500">Source / output (seconds)</dt><dd>{item.aiUse.sourceDurationSeconds ?? "Not declared"} / {item.aiUse.outputDurationSeconds ?? "Not declared"}</dd></div>
              <div><dt className="text-slate-500">Source / embedding retention (days)</dt><dd>{item.aiUse.sourceRetentionDays ?? "Not declared"} / {item.aiUse.embeddingRetentionDays ?? "Not declared"}</dd></div>
              <div><dt className="text-slate-500">Lyric characters</dt><dd>{item.aiUse.lyricCharacters ?? "Not declared"}</dd></div>
              <div><dt className="text-slate-500">Accepted safeguards</dt><dd>{item.aiUse.acceptedSafeguards?.map(label).join(", ") || "None declared"}</dd></div>
            </>}
          </dl>
          {item.myDecision && <p className="mt-3 text-sm font-medium text-slate-800">{item.myDecision === "approved" ? "You approved this request." : "You declined this request."}</p>}
          {item.needsMyDecision && <div className="artist-request-answer mt-4 space-y-3 border-t border-slate-200 pt-4">
            <p className="text-sm font-medium text-slate-900">{`${orgName} is waiting for your answer.`}</p>
            <label htmlFor={`artist-request-note-${item.id}`} className="block text-sm text-slate-700">{`Note for ${orgName} (optional)`}
              <textarea id={`artist-request-note-${item.id}`} value={answerNotes[item.id] || ""} maxLength={2000} disabled={busy} onChange={event => setAnswerNotes(notes => ({ ...notes, [item.id]: event.target.value }))} className="mt-1 min-h-16 w-full rounded-xl border border-slate-300 px-3 py-2" /></label>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy} onClick={() => answer(item, "approved")} className="rounded-xl bg-blue-700 px-5 py-2.5 font-medium text-white disabled:opacity-40">Approve</button>
              <button type="button" disabled={busy} onClick={() => answer(item, "declined")} className="rounded-xl border border-slate-300 px-5 py-2.5 font-medium text-slate-800 disabled:opacity-40">Decline</button>
            </div>
          </div>}
        </article>)}</div>}
      </section>
    </>}
  </div>;
}
