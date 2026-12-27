import React from "react";
import { sessionRequest } from "../utils/http";
import { label } from "./ConnectedCatalogs";

type Person = { accessId: string; email: string; grantedAt: string; revokedAt: string | null };
type Consent = { version: number; choices: Record<string, string>; note: string | null; recordedAt: string | null };
type Summary = { clientId: string; consentRequired: boolean; access: Person[]; current: Consent | null };
type Invitation = { email: string; consentRequired: boolean; sent: boolean; signInUrl: string;
  policyConflicts: { workKey: string; uses: string[] }[]; devLink?: string; deliveryError?: string };

const COUNTED = [["allow", "Allow"], ["ask", "Ask each time"], ["refuse", "Refuse"]] as const;
const errorText = (caught: unknown) => caught instanceof Error ? caught.message : "Please try again.";
const dateText = (value: string | null) => value ? new Date(value).toLocaleDateString() : "earlier";

export function ClientArtistAccess({ apiBase = "", sessionId, organizationId, client, workTitle }: {
  apiBase?: string; sessionId: string; organizationId: string;
  client: { id: string; name: string; contactEmail?: string }; workTitle: (workKey: string) => string;
}) {
  const [open, setOpen] = React.useState(false);
  const [summary, setSummary] = React.useState<Summary | null>(null);
  const [loadError, setLoadError] = React.useState("");
  const [email, setEmail] = React.useState(client.contactEmail || "");
  const [binding, setBinding] = React.useState(true);
  const [invitation, setInvitation] = React.useState<Invitation | null>(null);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [revokeReasons, setRevokeReasons] = React.useState<Record<string, string>>({});
  const [changeReason, setChangeReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const busyRef = React.useRef(false);
  const readSequence = React.useRef(0);
  const alive = React.useRef(true);
  React.useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const root = `/v1/organizations/${encodeURIComponent(organizationId)}/catalog/clients/${encodeURIComponent(client.id)}`;
  const panelId = `artist-access-panel-${client.id}`;
  const bindingHintId = `artist-invite-binding-hint-${client.id}`;

  async function reload() {
    const sequence = ++readSequence.current;
    try {
      const data = await sessionRequest<Summary>(apiBase, sessionId, `${root}/artist-consent`);
      if (!alive.current || sequence !== readSequence.current) return;
      setSummary(data); setLoadError("");
      // An invitation also sets the requirement for the whole client, so start from its current setting once one exists.
      setBinding(data.access.length ? data.consentRequired : true);
    } catch (caught) {
      if (alive.current && sequence === readSequence.current) { setSummary(null); setLoadError(errorText(caught)); }
    }
  }

  function toggle() {
    setOpen(!open);
    if (!open) void reload();
  }

  async function write(action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(""); setNotice(""); setInvitation(null);
    try { await action(); }
    catch (caught) { if (alive.current) setError(errorText(caught)); }
    finally { busyRef.current = false; if (alive.current) setBusy(false); }
  }

  function invite(event: React.FormEvent) {
    event.preventDefault();
    const address = email.trim();
    if (!address) return;
    void write(async () => {
      const result = await sessionRequest<Invitation>(apiBase, sessionId, `${root}/artist-access`, { method: "POST", body: { email: address, consent_required: binding } });
      if (!alive.current) return;
      setInvitation(result);
      await reload();
    });
  }

  function revoke(person: Person) {
    const reason = (revokeReasons[person.accessId] || "").trim();
    if (!reason) return;
    void write(async () => {
      await sessionRequest(apiBase, sessionId, `${root}/artist-access/${encodeURIComponent(person.accessId)}/revoke`, { method: "POST", body: { reason } });
      if (!alive.current) return;
      setRevokeReasons(current => ({ ...current, [person.accessId]: "" }));
      setNotice(`Access removed for ${person.email}.`);
      await reload();
    });
  }

  function changeRequirement(required: boolean) {
    const reason = changeReason.trim();
    if (!reason) return;
    void write(async () => {
      await sessionRequest(apiBase, sessionId, `${root}/consent-requirement`, { method: "PUT", body: { consent_required: required, reason } });
      if (!alive.current) return;
      setChangeReason("");
      setNotice(required ? "The artist's choices are now binding." : "The artist's choices are now guidance.");
      await reload();
    });
  }

  const current = summary?.current;
  const conflicts = invitation?.policyConflicts.length || 0;
  return <div id={`client-artist-access-${client.id}`} className="client-artist-access mt-3 border-t border-slate-200 pt-3">
    <button type="button" aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={toggle} className="text-sm font-medium text-blue-800">Artist access</button>
    {open && <div id={panelId} className="mt-3 space-y-4">
      {loadError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{loadError}</p>}
      {!summary && !loadError && <p className="text-sm text-slate-500">Loading artist access…</p>}
      {summary && !summary.access.length && <p className="text-sm text-slate-500">No one has been invited for this client yet.</p>}
      {summary && summary.access.length > 0 && <section aria-label={`Artist choices for ${client.name}`} className="client-artist-consent space-y-3 rounded-xl border border-slate-200 p-4">
        <p className="text-sm text-slate-700">{summary.consentRequired
          ? "The artist's choices are binding. A use they refuse is blocked, and a use set to Ask me each time holds a grant until they approve it."
          : "The artist's choices are guidance. They don't hold or block requests."}</p>
        {current ? <>
          <p className="text-sm text-slate-700">{`Version ${current.version}, saved ${dateText(current.recordedAt)}.`}</p>
          <dl className="grid grid-cols-3 gap-2 text-center">{COUNTED.map(([choice, term]) => <div key={choice} className="rounded-lg bg-slate-50 p-2">
            <dt className="text-xs text-slate-500">{term}</dt>
            <dd className="text-lg font-semibold text-slate-950">{String(Object.values(current.choices).filter(value => value === choice).length)}</dd></div>)}</dl>
          {current.note && <p className="text-sm text-slate-700">{`Artist's note: ${current.note}`}</p>}
        </> : <p className="text-sm text-slate-700">The artist has not saved choices yet, so every AI use counts as Ask me each time.</p>}
        <ul id={`artist-access-people-${client.id}`} aria-label={`People with access for ${client.name}`} className="space-y-2">{summary.access.map(person => <li key={person.accessId} className="rounded-lg border border-slate-200 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="break-all font-medium text-slate-900">{person.email}</span>
            <span className="text-xs text-slate-500">{person.revokedAt ? `Access removed ${dateText(person.revokedAt)}` : `Invited ${dateText(person.grantedAt)}`}</span>
          </div>
          {!person.revokedAt && <div className="mt-2 flex flex-wrap gap-2">
            <input aria-label={`Reason for removing access for ${person.email}`} value={revokeReasons[person.accessId] || ""} maxLength={2000} disabled={busy}
              onChange={event => setRevokeReasons(reasons => ({ ...reasons, [person.accessId]: event.target.value }))}
              className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm" placeholder="Required reason" />
            <button type="button" disabled={busy || !(revokeReasons[person.accessId] || "").trim()} onClick={() => revoke(person)} className="rounded-lg border border-red-300 px-3 py-2 text-sm font-medium text-red-800 disabled:opacity-40">Revoke access</button>
          </div>}
        </li>)}</ul>
        <div className="flex flex-wrap gap-2 border-t border-slate-200 pt-3">
          <input aria-label="Reason for this change" value={changeReason} maxLength={2000} disabled={busy} onChange={event => setChangeReason(event.target.value)}
            className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm" placeholder="Reason for changing how choices apply" />
          <button type="button" disabled={busy || !changeReason.trim()} onClick={() => changeRequirement(!summary.consentRequired)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-800 disabled:opacity-40">
            {summary.consentRequired ? "Treat choices as guidance" : "Make choices binding"}</button>
        </div>
      </section>}
      {summary && <form id={`artist-invite-${client.id}`} aria-label={`Invite the artist for ${client.name}`} onSubmit={invite} className="space-y-3">
        <div>
          <label htmlFor={`artist-invite-email-${client.id}`} className="block text-sm font-medium text-slate-800">Artist's email</label>
          <input id={`artist-invite-email-${client.id}`} type="email" required value={email} maxLength={320} disabled={busy} onChange={event => setEmail(event.target.value)}
            className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2" placeholder="artist@example.com" />
        </div>
        <div>
          <label htmlFor={`artist-invite-binding-${client.id}`} className="flex items-center gap-2 text-sm font-medium text-slate-800">
            <input id={`artist-invite-binding-${client.id}`} type="checkbox" checked={binding} disabled={busy || summary.access.length > 0} aria-describedby={bindingHintId} onChange={event => setBinding(event.target.checked)} />
            Their choices are binding</label>
          <p id={bindingHintId} className="mt-1 text-xs text-slate-500">{`A use they refuse is blocked, and a use set to Ask me each time waits for their answer before you can grant it. Unchecked, their choices are guidance. This setting covers everyone you invite for ${client.name}.`}</p>
        </div>
        <button type="submit" disabled={busy || !email.trim()} className="rounded-xl bg-blue-700 px-5 py-2.5 font-medium text-white disabled:opacity-40">Invite artist</button>
      </form>}
      {invitation && <div id={`artist-invite-result-${client.id}`} role="status" className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-950">
        <p>{`${invitation.email} can now see the works you manage for ${client.name}.`}</p>
        {invitation.sent && <p>{`An invitation with a sign-in link went to ${invitation.email}.`}</p>}
        {!invitation.sent && !invitation.deliveryError && <p>{`No invitation email went out because this node has no email delivery set up. Ask them to sign in at ${invitation.signInUrl} with this address.`}</p>}
        {invitation.devLink && <p><a href={invitation.devLink} className="font-medium underline">Open the development sign-in link</a></p>}
        {conflicts > 0 && <div>
          <p>{`${conflicts === 1 ? "This work's policy allows" : "These works' policies allow"} AI uses the artist's current choices do not permit. Their choices apply to each request, so update ${conflicts === 1 ? "it" : "them"} in Policies to match:`}</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">{invitation.policyConflicts.map(conflict => <li key={conflict.workKey}>{`${workTitle(conflict.workKey)}: ${conflict.uses.map(label).join(", ")}`}</li>)}</ul>
        </div>}
      </div>}
      {invitation?.deliveryError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{invitation.deliveryError}</p>}
      {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{error}</p>}
      <div role="status" aria-live="polite" className="text-sm font-medium text-emerald-800">{notice}</div>
    </div>}
  </div>;
}
