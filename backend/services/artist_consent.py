"""Which client a work belongs to, and what that client's artist has agreed to for each AI use."""
from dataclasses import dataclass
from typing import Optional

from models import (ArtistAccessRecord, ArtistConsentRecord, ArtistRequestDecisionRecord, CatalogAssetRecord,
                    CatalogAssignmentRecord, CatalogClientRecord, ClientConsentSettingRecord, RightsContractRecord,
                    UserRecord)
from services.policy_vocabulary import AI_USAGE_KEYS

CHOICES = ("allow", "ask", "refuse")


def consent_usage(usage):
    return "ai_model_training" if usage == "ai_training_recursive" else usage


@dataclass(frozen=True)
class ConsentGate:
    """The binding answer for one AI use of one work; decision is the artist's answer to one request."""
    client_id: str
    choice: str
    decision: Optional[str]


def _current_assignments(db, asset_ids):
    current = {}
    if asset_ids:
        rows = db.query(CatalogAssignmentRecord).filter(CatalogAssignmentRecord.catalog_asset_id.in_(asset_ids)).all()
        for row in sorted(rows, key=lambda row: (row.created_at, row.id)):
            current[row.catalog_asset_id] = row
    return current


def work_client(db, *, org_id, work_key) -> Optional[CatalogClientRecord]:
    """The client the label's current catalog record assigns this work to, as the catalog screen shows it."""
    asset = (db.query(CatalogAssetRecord).filter_by(org_id=org_id, work_key=work_key)
             .order_by(CatalogAssetRecord.version.desc()).first())
    assignment = _current_assignments(db, [asset.id]).get(asset.id) if asset else None
    return db.get(CatalogClientRecord, assignment.client_id) if assignment and assignment.client_id else None


def client_works(db, *, org_id, client_id) -> list:
    latest = {}
    for asset in db.query(CatalogAssetRecord).filter_by(org_id=org_id).all():
        if asset.work_key not in latest or asset.version > latest[asset.work_key].version:
            latest[asset.work_key] = asset
    current = _current_assignments(db, [asset.id for asset in latest.values()])
    return sorted((asset for asset in latest.values()
                   if current.get(asset.id) and current[asset.id].client_id == client_id), key=lambda asset: asset.work_key)


def consent_required(db, client_id) -> bool:
    setting = db.query(ClientConsentSettingRecord).filter_by(client_id=client_id).first()
    return bool(setting and setting.consent_required)


def current_consent(db, client_id) -> Optional[ArtistConsentRecord]:
    return (db.query(ArtistConsentRecord).filter_by(client_id=client_id)
            .order_by(ArtistConsentRecord.version.desc()).first())


def effective_choices(record: Optional[ArtistConsentRecord]) -> dict:
    """An artist who has not answered is asked about every use."""
    return dict(record.choices) if record else {key: "ask" for key in AI_USAGE_KEYS}


def consent_gate(db, *, org_id, work_key, usage, permission_id=None) -> Optional[ConsentGate]:
    """None when no binding consent applies: a non-AI use, an unassigned work, or advisory consent."""
    usage = consent_usage(usage)
    if usage not in AI_USAGE_KEYS:
        return None
    client = work_client(db, org_id=org_id, work_key=work_key)
    if client:
        # Serialize grant evaluation with consent, requirement and access changes.
        db.query(CatalogClientRecord).filter_by(id=client.id).with_for_update().one()
    if not client or not consent_required(db, client.id):
        return None
    decision = None
    if permission_id:
        answer = db.query(ArtistRequestDecisionRecord).filter_by(permission_request_id=permission_id, client_id=client.id).first()
        decision = answer.decision if answer else None
    return ConsentGate(client.id, effective_choices(current_consent(db, client.id))[usage], decision)


def conflicting_uses(usage_matrix: dict, choices: dict) -> list:
    """A refused use must be blocked, and a use the artist wants to be asked about cannot be automatic."""
    # The policy evaluator treats a use the matrix omits as blocked.
    return [key for key in [*AI_USAGE_KEYS, "ai_training_recursive"]
            if (choices[consent_usage(key)] == "refuse" and usage_matrix.get(key, "blocked") != "blocked")
            or (choices[consent_usage(key)] == "ask" and usage_matrix.get(key) == "allowed")]


def policy_conflicts(db, *, org_id, client_id, choices) -> list:
    conflicts = []
    for asset in client_works(db, org_id=org_id, client_id=client_id):
        policy = db.query(RightsContractRecord).filter_by(owner_org_id=org_id, key=asset.work_key).first()
        uses = conflicting_uses(((policy.contract_json or {}).get("matrix") or {}).get("usage") or {}, choices) if policy else []
        if uses:
            conflicts.append({"workKey": asset.work_key, "uses": uses})
    return conflicts


def active_access(db, *, client_id, user_id) -> Optional[ArtistAccessRecord]:
    return db.query(ArtistAccessRecord).filter_by(client_id=client_id, user_id=user_id, revoked_at=None).first()


def has_active_access(db, email) -> bool:
    return (db.query(ArtistAccessRecord).join(UserRecord, UserRecord.id == ArtistAccessRecord.user_id)
            .filter(UserRecord.email == email, ArtistAccessRecord.revoked_at.is_(None)).first()) is not None
