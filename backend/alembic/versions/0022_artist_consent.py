"""Artist access to a client's works, signed AI consent versions, and per-request artist answers."""
from alembic import op
import sqlalchemy as sa

revision = "0022_artist_consent"
down_revision = "0021_federated_requests"
branch_labels = None
depends_on = None

TABLES = ("rn_artist_request_decisions", "rn_artist_consents", "rn_artist_access", "rn_client_consent_settings")


def upgrade():
    op.create_table("rn_client_consent_settings",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("org_id", sa.String(), sa.ForeignKey("rn_organizations.id"), nullable=False),
        sa.Column("client_id", sa.String(), sa.ForeignKey("rn_catalog_clients.id"), nullable=False, unique=True),
        sa.Column("consent_required", sa.Boolean(), nullable=False),
        sa.Column("updated_by_user_id", sa.String(), sa.ForeignKey("rc_users.id"), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False))
    op.create_index("ix_rn_client_consent_settings_org_id", "rn_client_consent_settings", ["org_id"])
    op.create_table("rn_artist_access",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("org_id", sa.String(), sa.ForeignKey("rn_organizations.id"), nullable=False),
        sa.Column("client_id", sa.String(), sa.ForeignKey("rn_catalog_clients.id"), nullable=False),
        sa.Column("user_id", sa.String(), sa.ForeignKey("rc_users.id"), nullable=False),
        sa.Column("granted_by_user_id", sa.String(), sa.ForeignKey("rc_users.id"), nullable=False),
        sa.Column("granted_at", sa.DateTime(), nullable=False),
        sa.Column("revoked_at", sa.DateTime(), nullable=True),
        sa.Column("revoked_by_user_id", sa.String(), sa.ForeignKey("rc_users.id"), nullable=True),
        sa.Column("revoke_reason", sa.Text(), nullable=True),
        sa.UniqueConstraint("client_id", "user_id", name="uq_rn_artist_access_client_user"))
    for column in ("org_id", "client_id", "user_id"):
        op.create_index(f"ix_rn_artist_access_{column}", "rn_artist_access", [column])
    op.create_table("rn_artist_consents",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("org_id", sa.String(), sa.ForeignKey("rn_organizations.id"), nullable=False),
        sa.Column("client_id", sa.String(), sa.ForeignKey("rn_catalog_clients.id"), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("choices", sa.JSON(), nullable=False),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("recorded_by_user_id", sa.String(), sa.ForeignKey("rc_users.id"), nullable=False),
        sa.Column("statement", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.UniqueConstraint("client_id", "version", name="uq_rn_artist_consent_client_version"))
    for column in ("org_id", "client_id"):
        op.create_index(f"ix_rn_artist_consents_{column}", "rn_artist_consents", [column])
    op.create_table("rn_artist_request_decisions",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("org_id", sa.String(), sa.ForeignKey("rn_organizations.id"), nullable=False),
        sa.Column("client_id", sa.String(), sa.ForeignKey("rn_catalog_clients.id"), nullable=False),
        sa.Column("permission_request_id", sa.String(), sa.ForeignKey("rn_permission_requests.id"), nullable=False),
        sa.Column("decision", sa.String(), nullable=False),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("decided_by_user_id", sa.String(), sa.ForeignKey("rc_users.id"), nullable=False),
        sa.Column("statement", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.UniqueConstraint("permission_request_id", "client_id", name="uq_rn_artist_request_decision"))
    for column in ("org_id", "permission_request_id"):
        op.create_index(f"ix_rn_artist_request_decisions_{column}", "rn_artist_request_decisions", [column])


def downgrade():
    bind = op.get_bind()
    held = sum(bind.execute(sa.text(f"SELECT COUNT(*) FROM {table}")).scalar_one() for table in TABLES)
    if held:
        raise RuntimeError("Downgrade blocked: revision 0021 cannot preserve artist access or consent records")
    for column in ("org_id", "permission_request_id"):
        op.drop_index(f"ix_rn_artist_request_decisions_{column}", table_name="rn_artist_request_decisions")
    op.drop_table("rn_artist_request_decisions")
    for column in ("org_id", "client_id"):
        op.drop_index(f"ix_rn_artist_consents_{column}", table_name="rn_artist_consents")
    op.drop_table("rn_artist_consents")
    for column in ("org_id", "client_id", "user_id"):
        op.drop_index(f"ix_rn_artist_access_{column}", table_name="rn_artist_access")
    op.drop_table("rn_artist_access")
    op.drop_index("ix_rn_client_consent_settings_org_id", table_name="rn_client_consent_settings")
    op.drop_table("rn_client_consent_settings")
