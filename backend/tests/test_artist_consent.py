"""Artists see their own works, and their recorded consent limits what the label can grant."""
import base64
import csv
import io
import uuid

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

import main
from main import SessionLocal, default_ai_policy, limiter, receipt_signer, settings
from models import AuditEventRecord, PermissionRequestRecord
from services.artist_consent import conflicting_uses
from services.policy_vocabulary import AI_SAFEGUARD_KEYS, AI_USAGE_KEYS, RESTRICTION_KEYS, USAGE_KEYS
from services.receipts import canonical_json
from test_api import client, _session_headers

USE = "ai_grounded_generation"
AI_USE = {
    "inputAssets": ["stems"], "modelScope": "private_single_tenant", "acceptedSafeguards": list(AI_SAFEGUARD_KEYS),
    "sourceDurationSeconds": 20, "outputDurationSeconds": 45, "lyricCharacters": 0,
    "sourceRetentionDays": 7, "embeddingRetentionDays": 14,
}


def world(*, usage="allowed"):
    suffix = uuid.uuid4().hex[:10].upper()
    label_headers = _session_headers(f"label-{suffix.lower()}@example.test")
    operator = _session_headers("operator@example.com", role="admin")
    org = client.post("/v1/organizations", headers=label_headers, json={
        "slug": f"label-{suffix.lower()}", "name": "Example Records", "controlled_right_types": ["master"]}).json()
    root = f"/v1/organizations/{org['id']}"
    clients, isrcs, emails = {}, {"mara": f"ZZ{suffix}", "other": f"ZY{suffix}"}, {}
    for reference in isrcs:
        emails[reference] = f"{reference}-{suffix.lower()}@example.test"
        created = client.post(root + "/catalog/clients", headers=label_headers, json={
            "name": f"{reference.title()} (fictional)", "external_reference": reference, "contact_email": emails[reference]})
        assert created.status_code == 201, created.text
        clients[reference] = created.json()
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=["item_type", "title", "isrc", "client_reference"])
    writer.writeheader()
    for reference, isrc in isrcs.items():
        writer.writerow({"item_type": "recording", "title": f"{reference.title()} song", "isrc": isrc, "client_reference": reference})
    batch = client.post(root + "/catalog/imports/csv", headers=label_headers,
                        files={"file": ("fictional.csv", output.getvalue(), "text/csv")})
    assert batch.status_code == 201, batch.text
    committed = client.post(root + f"/catalog/imports/{batch.json()['id']}/commit", headers=label_headers,
                            json={"confirm_import": True, "expected_preview_digest": batch.json()["previewDigest"]})
    assert committed.status_code == 200, committed.text
    data = {"root": root, "org": org, "label": label_headers, "operator": operator, "clients": clients,
            "isrcs": isrcs, "emails": emails, "work_key": f"isrc:{isrcs['mara']}"}
    policy = publish(data, usage)
    assert policy.status_code == 200, policy.text
    claim = client.post("/v1/authority-claims", headers=label_headers, json={
        "org_id": org["id"], "rights_contract_id": policy.json()["id"], "right_type": "master", "territory": "US",
        "evidence": {"source": "contract", "reference": f"master-{suffix}", "share": "100.0000"}}).json()
    verified = client.post(f"/v1/authority-claims/{claim['id']}/verify", headers=operator,
                           json={"evidence_note": "Master agreement reviewed"})
    assert verified.status_code == 200, verified.text
    data["requester"] = _session_headers(f"lab-{suffix.lower()}@example.test")
    data["requester_org"] = client.post("/v1/organizations", headers=data["requester"], json={
        "slug": f"lab-{suffix.lower()}", "name": "Licensed Model Lab"}).json()
    data["claim"] = claim
    return data


def publish(data, value, *, key=USE):
    url = f"{data['root']}/rights/{data['work_key']}"
    current = client.get(url, headers=data["label"])
    usage = {usage_key: "blocked" for usage_key in USAGE_KEYS}
    usage[USE] = "allowed"
    usage[key] = value
    ai_policy = default_ai_policy("blocked")
    ai_policy["inputs"]["stems"] = "allowed"
    ai_policy["modelScopes"]["private_single_tenant"] = "allowed"
    # Required attribution always routes AI uses to a person, so "allowed" could never be automatic.
    ai_policy["safeguards"]["attribution"] = False
    ai_policy["limits"] = {"maxSourceDurationSeconds": 30, "maxOutputDurationSeconds": 60, "maxLyricCharacters": 500,
                           "sourceRetentionDays": 7, "embeddingRetentionDays": 30}
    return client.put(url, headers=data["label"], json={
        "artist_name": "Mara (fictional)",
        "expected_version": current.json()["version"] if current.status_code == 200 else 0,
        "contract": {"policyVersion": "clef.rights-policy.v2", "aiPolicy": ai_policy,
                     "matrix": {"usage": usage, "restrictions": {k: "allowed" for k in RESTRICTION_KEYS}}}})


def invite(data, reference="mara", **body):
    client_id = data["clients"][reference]["id"]
    return client.post(f"{data['root']}/catalog/clients/{client_id}/artist-access", headers=data["label"], json=body)


def artist(data, reference="mara"):
    return _session_headers(data["emails"][reference])


def choices(**overrides):
    return {**{key: "allow" for key in AI_USAGE_KEYS}, **overrides}


def record_consent(data, headers, selected, *, expected_version=0, reference="mara"):
    return client.put(f"/v1/artist/clients/{data['clients'][reference]['id']}/consent", headers=headers,
                      json={"choices": selected, "note": "My choices for AI use", "expected_version": expected_version})


def request(data, usage=USE):
    return client.post("/v1/permission-requests", headers=data["requester"], json={
        "requester_org_id": data["requester_org"]["id"], "authority_claim_id": data["claim"]["id"],
        "intended_usage": usage, "territory": "US", "term_start": "2026-12-01", "term_end": "2027-11-30",
        "context": {"restrictionCategories": [], "aiUse": AI_USE}})


def decide(data, permission_id, decision="approved"):
    return client.post(f"/v1/permission-requests/{permission_id}/decide", headers=data["label"],
                       json={"decision": decision, "note": "Reviewed declared use and the artist's choices"})


def artist_decision(data, headers, permission_id, decision):
    return client.post(f"/v1/artist/clients/{data['clients']['mara']['id']}/permission-requests/{permission_id}/decision",
                       headers=headers, json={"decision": decision, "note": "My answer for this use"})


def reasons(permission_id):
    with SessionLocal() as db:
        return db.get(PermissionRequestRecord, permission_id).context["policyEvaluation"]["reasons"]


def assert_signed_by_this_node(statement):
    proof = statement["proof"]
    assert proof["keyId"] == receipt_signer.key_id
    key = Ed25519PublicKey.from_public_bytes(base64.urlsafe_b64decode(proof["publicKey"] + "=" * (-len(proof["publicKey"]) % 4)))
    signature = base64.urlsafe_b64decode(proof["signature"] + "=" * (-len(proof["signature"]) % 4))
    key.verify(signature, canonical_json(statement["payload"]))


def test_invited_artist_sees_only_their_own_works():
    data = world()
    invited = invite(data)
    assert invited.status_code == 201, invited.text
    assert invited.json()["email"] == data["emails"]["mara"]
    assert invited.json()["consentRequired"] is True
    headers = artist(data)
    access = client.get("/v1/artist/access", headers=headers).json()["access"]
    assert [row["clientId"] for row in access] == [data["clients"]["mara"]["id"]]
    assert access[0]["orgName"] == "Example Records"
    view = client.get(f"/v1/artist/clients/{data['clients']['mara']['id']}", headers=headers)
    assert view.status_code == 200, view.text
    assert [work["workKey"] for work in view.json()["works"]] == [data["work_key"]]
    assert view.json()["consent"]["choices"] == {key: "ask" for key in AI_USAGE_KEYS}
    assert client.get(f"/v1/artist/clients/{data['clients']['other']['id']}", headers=headers).status_code == 404
    stranger = _session_headers(f"stranger-{uuid.uuid4().hex[:8]}@example.test")
    assert client.get(f"/v1/artist/clients/{data['clients']['mara']['id']}", headers=stranger).status_code == 404
    assert client.get(f"{data['root']}/catalog/clients", headers=headers).status_code == 403


def test_unanswered_required_consent_holds_the_grant_for_the_artist():
    data = world(usage="allowed")
    assert invite(data).status_code == 201
    pending = request(data)
    assert pending.status_code == 200, pending.text
    assert pending.json()["status"] == "pending"
    assert "artist_consent:ask" in reasons(pending.json()["id"])
    held = decide(data, pending.json()["id"])
    assert held.status_code == 409
    assert "artist's approval" in held.json()["detail"]["message"]
    headers = artist(data)
    view = client.get(f"/v1/artist/clients/{data['clients']['mara']['id']}", headers=headers).json()
    assert [(row["id"], row["needsMyDecision"]) for row in view["requests"]] == [(pending.json()["id"], True)]
    answered = artist_decision(data, headers, pending.json()["id"], "approved")
    assert answered.status_code == 201, answered.text
    assert_signed_by_this_node(answered.json()["statement"])
    granted = decide(data, pending.json()["id"])
    assert granted.status_code == 200, granted.text
    receipt = granted.json()["receipt"]
    assert "artist_consent:approved" in receipt["payload"]["permission"]["context"]["policyEvaluation"]["reasons"]
    assert client.post("/v1/receipts/verify", json={"receipt": receipt}).json()["valid"]


def test_artist_decline_blocks_the_grant_but_not_a_rejection():
    data = world(usage="requires_approval")
    assert invite(data).status_code == 201
    pending = request(data).json()
    headers = artist(data)
    assert artist_decision(data, headers, pending["id"], "declined").status_code == 201
    assert artist_decision(data, headers, pending["id"], "approved").status_code == 409
    blocked = decide(data, pending["id"])
    assert blocked.status_code == 409
    assert "declined" in blocked.json()["detail"]["message"]
    assert decide(data, pending["id"], "rejected").status_code == 200


def test_refusal_blocks_new_requests_and_policies_that_allow_the_use():
    data = world(usage="requires_approval")
    assert invite(data).status_code == 201
    recorded = record_consent(data, artist(data), choices(**{USE: "refuse"}))
    assert recorded.status_code == 200, recorded.text
    assert [row["workKey"] for row in recorded.json()["policyConflicts"]] == [data["work_key"]]
    assert_signed_by_this_node(recorded.json()["statement"])
    refused = request(data)
    assert refused.status_code == 409
    assert refused.json()["detail"]["message"] == "The artist has declined this use"
    with SessionLocal() as db:
        assert db.query(PermissionRequestRecord).filter_by(authority_claim_id=data["claim"]["id"]).count() == 0
    assert publish(data, "requires_approval").status_code == 409
    assert publish(data, "allowed").status_code == 409
    assert publish(data, "blocked").status_code == 200


def test_legacy_training_honors_refusal_and_invites_cannot_downgrade_it():
    data = world()
    assert publish(data, "allowed", key="ai_training_recursive").status_code == 200
    assert invite(data).status_code == 201
    assert invite(data, email=data["emails"]["other"], consent_required=False).status_code == 409
    assert record_consent(data, artist(data), choices(ai_model_training="refuse")).status_code == 200
    refused = request(data, "ai_training_recursive")
    assert refused.status_code == 409 and refused.json()["detail"]["artistConsent"]["choice"] == "refuse"
    assert publish(data, "allowed", key="ai_training_recursive").status_code == 409


def test_a_use_the_policy_does_not_list_is_blocked_and_cannot_conflict():
    # The node blocks unlisted uses, so refusing one asks nothing of the label.
    assert conflicting_uses({}, choices(ai_synthetic_voice="refuse", ai_model_training="ask")) == []
    assert conflicting_uses({"ai_synthetic_voice": "requires_approval"}, choices(ai_synthetic_voice="refuse")) == ["ai_synthetic_voice"]


def test_consent_the_label_marks_advisory_does_not_hold_grants():
    data = world(usage="allowed")
    invited = invite(data, consent_required=False)
    assert invited.status_code == 201, invited.text
    assert invited.json()["consentRequired"] is False
    assert record_consent(data, artist(data), choices(**{USE: "refuse"})).status_code == 200
    granted = request(data)
    assert granted.status_code == 200, granted.text
    assert granted.json()["status"] == "approved"


def test_consent_change_flags_existing_grants_without_revoking_them():
    data = world(usage="allowed")
    granted = request(data).json()
    assert granted["status"] == "approved"
    assert invite(data).status_code == 201
    recorded = record_consent(data, artist(data), choices(**{USE: "refuse"}))
    assert recorded.status_code == 200, recorded.text
    assert recorded.json()["flaggedGrants"] == [granted["id"]]
    with SessionLocal() as db:
        assert db.get(PermissionRequestRecord, granted["id"]).status == "approved"
        flagged = db.query(AuditEventRecord).filter_by(
            org_id=data["org"]["id"], action="permission_request.artist_consent_changed", resource_id=granted["id"]).all()
        assert len(flagged) == 1


def test_consent_versions_are_signed_ordered_and_complete():
    data = world()
    assert invite(data).status_code == 201
    headers = artist(data)
    first = record_consent(data, headers, choices())
    assert first.status_code == 200, first.text
    assert first.json()["version"] == 1
    payload = first.json()["statement"]["payload"]
    assert payload["clientId"] == data["clients"]["mara"]["id"] and payload["choices"] == choices()
    assert record_consent(data, headers, choices(), expected_version=0).status_code == 409
    missing = choices()
    missing.pop(USE)
    assert record_consent(data, headers, missing, expected_version=1).status_code == 422
    assert record_consent(data, headers, choices(**{USE: "maybe"}), expected_version=1).status_code == 422
    second = record_consent(data, headers, choices(**{USE: "ask"}), expected_version=1)
    assert second.json()["version"] == 2
    label_view = client.get(f"{data['root']}/catalog/clients/{data['clients']['mara']['id']}/artist-consent", headers=data["label"])
    assert label_view.status_code == 200, label_view.text
    assert label_view.json()["current"]["version"] == 2
    assert [row["version"] for row in label_view.json()["history"]] == [2, 1]


def test_revoked_access_loses_the_view_and_the_vote():
    data = world()
    invited = invite(data).json()
    headers = artist(data)
    revoked = client.post(f"{data['root']}/catalog/clients/{data['clients']['mara']['id']}/artist-access/{invited['accessId']}/revoke",
                          headers=data["label"], json={"reason": "Artist asked to leave the label"})
    assert revoked.status_code == 200, revoked.text
    assert client.get("/v1/artist/access", headers=headers).json()["access"] == []
    assert client.get(f"/v1/artist/clients/{data['clients']['mara']['id']}", headers=headers).status_code == 404
    assert record_consent(data, headers, choices()).status_code == 404


def test_public_sandbox_guests_invite_only_synthetic_addresses(monkeypatch):
    data = world()
    monkeypatch.setattr(settings, "NODE_DEPLOYMENT_MODE", "public_sandbox")
    assert invite(data).status_code == 422
    assert invite(data, email=f"mara-{uuid.uuid4().hex[:6]}@sandbox.invalid").status_code == 201


class RecordingProvider:
    enabled = True

    def __init__(self):
        self.sent = []

    def send(self, *, to_emails, subject, text):
        self.sent.append({"to": to_emails, "subject": subject, "text": text})


def test_invitation_email_names_the_label_and_carries_a_sign_in_link(monkeypatch):
    data = world()
    provider = RecordingProvider()
    monkeypatch.setattr(main, "notification_provider", provider)
    invited = invite(data)
    assert invited.status_code == 201, invited.text
    assert invited.json()["sent"] is True
    [message] = provider.sent
    assert message["to"] == [data["emails"]["mara"]]
    assert "Example Records" in message["subject"]
    assert "/login?token=" in message["text"]


def test_invited_artist_can_sign_in_on_an_operator_only_node(monkeypatch):
    data = world()
    monkeypatch.setattr(limiter, "enabled", False)
    monkeypatch.setattr(settings, "AUTH_SIGNUP_MODE", "operator_only")
    stranger = client.post("/auth/invite", json={"email": f"stranger-{uuid.uuid4().hex[:6]}@example.test"})
    assert stranger.status_code == 202 and "devLink" not in stranger.json()
    assert invite(data).status_code == 201
    link = client.post("/auth/invite", json={"email": data["emails"]["mara"]})
    assert link.status_code == 202 and "devLink" in link.json()
    token = link.json()["devLink"].split("token=", 1)[1]
    assert client.get("/auth/validate", params={"token": token}).status_code == 200
