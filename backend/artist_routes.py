"""Artists the label invites: their own works, their AI consent, and their answers to requests."""
import datetime as dt
import logging
from typing import Optional

from fastapi import Depends, Header, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from models import (ArtistAccessRecord, ArtistConsentRecord, ArtistRequestDecisionRecord, AuthorityClaimRecord,
                    CatalogClientRecord, ClientConsentSettingRecord, OrganizationRecord, PermissionRequestRecord,
                    RightsContractRecord, UserRecord)
from services.artist_consent import (CHOICES, active_access, client_works, consent_required, current_consent,
                                     consent_usage, effective_choices, policy_conflicts)
from services.policy_vocabulary import AI_USAGE_KEYS

DECISION_ROLES = {"owner", "admin", "rights_manager"}
ARTIST_DECISIONS = {"approved", "declined"}


def _request_scope(row):
    # Never forward the full requester context, provenance, or private reviewer notes.
    raw = (row.context or {}).get("aiUse")
    ai = {}
    if isinstance(raw, dict):
        for key in ("inputAssets", "acceptedSafeguards"):
            values = raw.get(key)
            if isinstance(values, list) and all(isinstance(value, str) for value in values):
                ai[key] = values
        if isinstance(raw.get("modelScope"), str):
            ai["modelScope"] = raw["modelScope"]
        for key in ("sourceDurationSeconds", "outputDurationSeconds", "lyricCharacters",
                    "sourceRetentionDays", "embeddingRetentionDays"):
            if type(raw.get(key)) in (int, float):
                ai[key] = raw[key]
    return {"territory": row.territory, "termStart": row.term_start, "termEnd": row.term_end, "aiUse": ai}


class ArtistInvite(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    email: Optional[str] = Field(default=None, max_length=320)
    consent_required: bool = True


class AccessRevocation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    reason: str = Field(min_length=1, max_length=2000)


class ConsentRequirement(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    consent_required: bool
    reason: str = Field(min_length=1, max_length=2000)


class ConsentInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    choices: dict[str, str]
    note: Optional[str] = Field(default=None, max_length=2000)
    expected_version: int = Field(ge=0)


class RequestAnswer(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    decision: str
    note: Optional[str] = Field(default=None, max_length=2000)


def _consent(record, *, required):
    return {"required": required, "version": record.version if record else 0, "choices": effective_choices(record),
            "note": record.note if record else None, "recordedAt": record.created_at if record else None,
            "statement": record.statement if record else None}


def register_artist_routes(app, *, get_db, require_user, require_membership, audit, write_lock, signer, settings,
                           magic, notifier):
    def private(response):
        response.headers["Cache-Control"] = "private, no-store"
        response.headers["Vary"] = "Authorization, X-Session-Id"

    def label_client(db, org_id, client_id, token, response):
        private(response)
        user = require_user(db, token)
        require_membership(db, org_id=org_id, user_id=user.id, allowed_roles=DECISION_ROLES)
        client = db.query(CatalogClientRecord).filter_by(id=client_id, org_id=org_id).first()
        if not client:
            raise HTTPException(404, "Client not found in this organization")
        return user, client

    def artist_client(db, client_id, token, response, *, lock=False):
        private(response)
        user = require_user(db, token)
        if lock:
            db.query(CatalogClientRecord).filter_by(id=client_id).with_for_update().first()
        # Not-found for strangers and revoked access alike, so a client ID reveals nothing.
        if not active_access(db, client_id=client_id, user_id=user.id):
            raise HTTPException(404, "No client with this ID is shared with your account")
        return user, db.get(CatalogClientRecord, client_id)

    def set_requirement(db, client, *, required, user):
        setting = db.query(ClientConsentSettingRecord).filter_by(client_id=client.id).first()
        if not setting:
            setting = ClientConsentSettingRecord(org_id=client.org_id, client_id=client.id, consent_required=required,
                                                 updated_by_user_id=user.id)
            db.add(setting)
        setting.consent_required, setting.updated_by_user_id, setting.updated_at = required, user.id, dt.datetime.utcnow()

    def client_requests(db, client):
        keys = [asset.work_key for asset in client_works(db, org_id=client.org_id, client_id=client.id)]
        if not keys:
            return []
        rows = (db.query(PermissionRequestRecord).join(AuthorityClaimRecord, AuthorityClaimRecord.id == PermissionRequestRecord.authority_claim_id)
                .filter(AuthorityClaimRecord.org_id == client.org_id, PermissionRequestRecord.work_key.in_(keys))
                .order_by(PermissionRequestRecord.requested_at.desc()).all())
        return rows

    def org_name(db, client):
        return db.get(OrganizationRecord, client.org_id).name

    def statement(db, kind, client, **fields):
        return signer.sign_statement({"schemaVersion": kind, "nodeId": signer.node_id, "orgId": client.org_id,
                                      "orgName": org_name(db, client), "clientId": client.id,
                                      "clientName": client.name, **fields})

    @app.post("/v1/organizations/{org_id}/catalog/clients/{client_id}/artist-access", status_code=201)
    def invite(org_id: str, client_id: str, req: ArtistInvite, response: Response, db: Session = Depends(get_db),
               x_session_id: str | None = Header(default=None)):
        user, client = label_client(db, org_id, client_id, x_session_id, response)
        email = (req.email or client.contact_email or "").strip().lower()
        try:
            email = magic._email(email)
        except ValueError as error:
            raise HTTPException(422, "Add the artist's email address, or record one on the client") from error
        # A public sandbox would otherwise email anyone a guest names.
        if (settings.NODE_DEPLOYMENT_MODE == "public_sandbox" and user.email.lower() not in settings.NODE_OPERATOR_EMAILS
                and not email.endswith("@sandbox.invalid")):
            raise HTTPException(422, "Public sandbox artists use synthetic @sandbox.invalid addresses")
        org = db.get(OrganizationRecord, org_id)
        with write_lock(db):
            db.query(CatalogClientRecord).filter_by(id=client.id).with_for_update().one()
            # Only the reasoned requirement endpoint may change an existing mandate.
            setting = db.query(ClientConsentSettingRecord).filter_by(client_id=client.id).first()
            if setting and setting.consent_required != req.consent_required:
                raise HTTPException(409, "Change the consent requirement separately before inviting another artist")
            person = db.query(UserRecord).filter(UserRecord.email == email).first()
            if not person:
                person = UserRecord(email=email, display_name=email.split("@", 1)[0], role="artist")
                db.add(person)
                db.flush()
            access = db.query(ArtistAccessRecord).filter_by(client_id=client.id, user_id=person.id).first()
            if access and access.revoked_at is None:
                raise HTTPException(409, "This person already has access to this client")
            if access:
                access.revoked_at = access.revoked_by_user_id = access.revoke_reason = None
                access.granted_by_user_id, access.granted_at = user.id, dt.datetime.utcnow()
            else:
                access = ArtistAccessRecord(org_id=org_id, client_id=client.id, user_id=person.id, granted_by_user_id=user.id)
                db.add(access)
            set_requirement(db, client, required=req.consent_required, user=user)
            db.flush()
            audit(db, org_id=org_id, action="artist.access.granted", resource_type="artist_access", resource_id=access.id,
                  actor_type="organization_member", actor_user_id=user.id,
                  details={"clientId": client.id, "consentRequired": req.consent_required})
            db.commit()
        conflicts = (policy_conflicts(db, org_id=org_id, client_id=client.id,
                                      choices=effective_choices(current_consent(db, client.id)))
                     if req.consent_required else [])
        result = {"accessId": access.id, "clientId": client.id, "email": email, "consentRequired": req.consent_required,
                  "sent": False, "signInUrl": settings.CONSOLE_BASE_URL, "policyConflicts": conflicts}
        if settings.NODE_DEPLOYMENT_MODE == "public_sandbox" and email.endswith("@sandbox.invalid"):
            return result
        link = magic.create_link(email)
        provider = notifier()
        if provider.enabled:
            try:
                provider.send(to_emails=[email], subject=f"{org.name} invited you to review your works on Clef", text=(
                    f"{org.name} uses Clef to answer requests to use its catalog with AI. They invited you to see "
                    f"your works and record what you agree to for each AI use.\n\n"
                    f"Sign in (this link works for {magic.link_exp_minutes} minutes): {link}\n\n"
                    f"Later, sign in at {settings.CONSOLE_BASE_URL} with this email address."))
                result["sent"] = True
            except Exception:
                logging.getLogger(__name__).exception("Artist invitation delivery failed")
                result["deliveryError"] = f"The invitation email could not be sent. Ask the artist to sign in at {settings.CONSOLE_BASE_URL}."
        if settings.ALLOW_DEV_MAGIC_LINKS:
            result["devLink"] = link
        return result

    @app.post("/v1/organizations/{org_id}/catalog/clients/{client_id}/artist-access/{access_id}/revoke")
    def revoke(org_id: str, client_id: str, access_id: str, req: AccessRevocation, response: Response,
               db: Session = Depends(get_db), x_session_id: str | None = Header(default=None)):
        user, client = label_client(db, org_id, client_id, x_session_id, response)
        with write_lock(db):
            db.query(CatalogClientRecord).filter_by(id=client.id).with_for_update().one()
            access = db.query(ArtistAccessRecord).filter_by(id=access_id, client_id=client.id).first()
            if not access:
                raise HTTPException(404, "Artist access not found for this client")
            if access.revoked_at:
                raise HTTPException(409, "This access is already revoked")
            access.revoked_at, access.revoked_by_user_id, access.revoke_reason = dt.datetime.utcnow(), user.id, req.reason.strip()
            audit(db, org_id=org_id, action="artist.access.revoked", resource_type="artist_access", resource_id=access.id,
                  actor_type="organization_member", actor_user_id=user.id,
                  details={"clientId": client.id, "reason": access.revoke_reason})
            db.commit()
        return {"accessId": access.id, "revokedAt": access.revoked_at}

    @app.put("/v1/organizations/{org_id}/catalog/clients/{client_id}/consent-requirement")
    def requirement(org_id: str, client_id: str, req: ConsentRequirement, response: Response,
                    db: Session = Depends(get_db), x_session_id: str | None = Header(default=None)):
        user, client = label_client(db, org_id, client_id, x_session_id, response)
        with write_lock(db):
            db.query(CatalogClientRecord).filter_by(id=client.id).with_for_update().one()
            set_requirement(db, client, required=req.consent_required, user=user)
            audit(db, org_id=org_id, action="artist.consent_requirement.changed", resource_type="catalog_client",
                  resource_id=client.id, actor_type="organization_member", actor_user_id=user.id,
                  details={"consentRequired": req.consent_required, "reason": req.reason.strip()})
            db.commit()
        return {"clientId": client.id, "consentRequired": req.consent_required}

    @app.get("/v1/organizations/{org_id}/catalog/clients/{client_id}/artist-consent")
    def label_view(org_id: str, client_id: str, response: Response, db: Session = Depends(get_db),
                   x_session_id: str | None = Header(default=None)):
        _, client = label_client(db, org_id, client_id, x_session_id, response)
        required = consent_required(db, client.id)
        history = (db.query(ArtistConsentRecord).filter_by(client_id=client.id)
                   .order_by(ArtistConsentRecord.version.desc()).all())
        people = db.query(ArtistAccessRecord, UserRecord).join(UserRecord, UserRecord.id == ArtistAccessRecord.user_id) \
            .filter(ArtistAccessRecord.client_id == client.id).order_by(ArtistAccessRecord.granted_at).all()
        return {"clientId": client.id, "consentRequired": required,
                "access": [{"accessId": access.id, "email": person.email, "grantedAt": access.granted_at,
                            "revokedAt": access.revoked_at} for access, person in people],
                "current": _consent(history[0], required=required) if history else None,
                "history": [_consent(row, required=required) for row in history]}

    @app.get("/v1/artist/access")
    def my_access(response: Response, db: Session = Depends(get_db), x_session_id: str | None = Header(default=None)):
        private(response)
        user = require_user(db, x_session_id)
        rows = (db.query(ArtistAccessRecord, CatalogClientRecord, OrganizationRecord)
                .join(CatalogClientRecord, CatalogClientRecord.id == ArtistAccessRecord.client_id)
                .join(OrganizationRecord, OrganizationRecord.id == ArtistAccessRecord.org_id)
                .filter(ArtistAccessRecord.user_id == user.id, ArtistAccessRecord.revoked_at.is_(None))
                .order_by(OrganizationRecord.name, CatalogClientRecord.name).all())
        return {"access": [{"accessId": access.id, "orgId": org.id, "orgName": org.name, "clientId": client.id,
                            "clientName": client.name, "consentRequired": consent_required(db, client.id)}
                           for access, client, org in rows]}

    @app.get("/v1/artist/clients/{client_id}")
    def my_client(client_id: str, response: Response, db: Session = Depends(get_db),
                  x_session_id: str | None = Header(default=None)):
        _, client = artist_client(db, client_id, x_session_id, response)
        required = consent_required(db, client.id)
        consent = current_consent(db, client.id)
        choices = effective_choices(consent)
        works = []
        for asset in client_works(db, org_id=client.org_id, client_id=client.id):
            policy = db.query(RightsContractRecord).filter_by(owner_org_id=client.org_id, key=asset.work_key).first()
            usage = ((policy.contract_json or {}).get("matrix") or {}).get("usage") or {} if policy else {}
            works.append({"workKey": asset.work_key, "title": asset.title, "itemType": asset.item_type,
                          "isrc": asset.isrc, "iswc": asset.iswc, "artist": asset.artist,
                          "policy": {"version": policy.version, "usage": {key: usage.get(key) for key in AI_USAGE_KEYS}}
                          if policy else None})
        answers = {row.permission_request_id: row.decision for row in
                   db.query(ArtistRequestDecisionRecord).filter_by(client_id=client.id).all()}
        requesters = {}
        requests = []
        for row in client_requests(db, client):
            if row.requester_org_id not in requesters:
                requesters[row.requester_org_id] = db.get(OrganizationRecord, row.requester_org_id)
            requests.append({"id": row.id, "workKey": row.work_key, "intendedUsage": row.intended_usage,
                             "status": row.status, **_request_scope(row), "requestedAt": row.requested_at,
                             "requester": requesters[row.requester_org_id].name if requesters[row.requester_org_id] else None,
                             "myDecision": answers.get(row.id),
                             "needsMyDecision": required and row.status == "pending" and row.id not in answers
                             and choices.get(consent_usage(row.intended_usage)) == "ask"})
        return {"client": {"id": client.id, "name": client.name, "orgId": client.org_id,
                                      "orgName": org_name(db, client)},
                "consent": _consent(consent, required=required), "works": works, "requests": requests}

    @app.put("/v1/artist/clients/{client_id}/consent")
    def record_consent(client_id: str, req: ConsentInput, response: Response, db: Session = Depends(get_db),
                       x_session_id: str | None = Header(default=None)):
        if set(req.choices) != set(AI_USAGE_KEYS):
            raise HTTPException(422, "Record a choice for every AI use")
        if any(value not in CHOICES for value in req.choices.values()):
            raise HTTPException(422, "Each choice must be allow, ask or refuse")
        with write_lock(db):
            user, client = artist_client(db, client_id, x_session_id, response, lock=True)
            previous = current_consent(db, client.id)
            version = previous.version if previous else 0
            if req.expected_version != version:
                raise HTTPException(409, {"message": "Your choices changed since this page loaded", "currentVersion": version})
            choices = {key: req.choices[key] for key in AI_USAGE_KEYS}
            before = previous.choices if previous else {}
            recorded_at = dt.datetime.utcnow()
            required = consent_required(db, client.id)
            note = req.note.strip() if req.note else None
            record = ArtistConsentRecord(org_id=client.org_id, client_id=client.id, version=version + 1, choices=choices,
                                         note=note, recorded_by_user_id=user.id, created_at=recorded_at,
                                         statement=statement(db, "clef.artist-consent.v1", client, version=version + 1,
                                                             choices=choices, consentRequired=required, note=note,
                                                             recordedAt=recorded_at.isoformat() + "Z"))
            db.add(record)
            db.flush()
            audit(db, org_id=client.org_id, action="artist.consent.recorded", resource_type="artist_consent",
                  resource_id=record.id, actor_type="artist", actor_user_id=user.id,
                  details={"clientId": client.id, "version": record.version, "choices": choices})
            # A stricter answer never revokes a grant on its own; the label reviews each one.
            flagged = []
            for grant in client_requests(db, client):
                usage = consent_usage(grant.intended_usage)
                choice = choices.get(usage)
                if grant.status == "approved" and choice in {"ask", "refuse"} and before.get(usage) != choice:
                    flagged.append(grant.id)
                    audit(db, org_id=client.org_id, action="permission_request.artist_consent_changed",
                          resource_type="permission_request", resource_id=grant.id, actor_type="artist",
                          actor_user_id=user.id, details={"clientId": client.id, "intendedUsage": grant.intended_usage,
                                                          "choice": choice, "consentVersion": record.version})
            db.commit()
        return {"version": record.version, "choices": choices, "statement": record.statement, "flaggedGrants": flagged,
                "policyConflicts": policy_conflicts(db, org_id=client.org_id, client_id=client.id, choices=choices)
                if required else []}

    @app.post("/v1/artist/clients/{client_id}/permission-requests/{permission_id}/decision", status_code=201)
    def answer(client_id: str, permission_id: str, req: RequestAnswer, response: Response,
               db: Session = Depends(get_db), x_session_id: str | None = Header(default=None)):
        if req.decision not in ARTIST_DECISIONS:
            raise HTTPException(422, "Answer approved or declined")
        with write_lock(db):
            # Match the permission -> client lock order used by grant issuance.
            db.query(PermissionRequestRecord).filter_by(id=permission_id).with_for_update().first()
            user, client = artist_client(db, client_id, x_session_id, response, lock=True)
            permission = next((row for row in client_requests(db, client) if row.id == permission_id), None)
            if not permission:
                raise HTTPException(404, "No request for this client's works has this ID")
            if permission.status != "pending":
                raise HTTPException(409, "Only a pending request can take your answer")
            if not consent_required(db, client.id) or effective_choices(current_consent(db, client.id)).get(consent_usage(permission.intended_usage)) != "ask":
                raise HTTPException(409, "Your recorded choices already answer this use")
            if db.query(ArtistRequestDecisionRecord).filter_by(permission_request_id=permission.id, client_id=client.id).first():
                raise HTTPException(409, "You already answered this request")
            decided_at = dt.datetime.utcnow()
            note = req.note.strip() if req.note else None
            record = ArtistRequestDecisionRecord(
                org_id=client.org_id, client_id=client.id, permission_request_id=permission.id, decision=req.decision,
                note=note, decided_by_user_id=user.id, created_at=decided_at,
                statement=statement(db, "clef.artist-request-decision.v1", client, permissionRequestId=permission.id,
                                    workKey=permission.work_key, intendedUsage=permission.intended_usage,
                                    **_request_scope(permission),
                                    decision=req.decision, note=note, decidedAt=decided_at.isoformat() + "Z"))
            db.add(record)
            db.flush()
            audit(db, org_id=client.org_id, action="artist.request.decided", resource_type="permission_request",
                  resource_id=permission.id, actor_type="artist", actor_user_id=user.id,
                  details={"clientId": client.id, "decision": req.decision})
            db.commit()
        return {"permissionRequestId": permission.id, "decision": record.decision, "statement": record.statement}
