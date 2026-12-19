"""SQLAlchemy models for paused Web Push tables and read-only/existing hotend schema mappings.

CRITICAL: Neither ``PausedPushBase`` nor ``HotendBase`` is passed to
``Base.metadata.create_all()`` in ``app/main.py``, guaranteeing the application
never auto-creates or alters these tables.
"""

from sqlalchemy import BigInteger, Boolean, Column, Date, DateTime, ForeignKey, Integer, Numeric, SmallInteger, String, Text, UniqueConstraint, func
from sqlalchemy.orm import DeclarativeBase, relationship

from app.db.base import hotend_table_args, hpr_fk, hpr_table_args


class PausedPushBase(DeclarativeBase):
    """Isolated base for paused Web Push notification tables (never auto-created)."""
    pass


class HotendBase(DeclarativeBase):
    """Isolated base for DB-developer-managed ``hotend.*`` tables (never auto-created)."""
    pass


class PushSubscription(PausedPushBase):
    __tablename__ = "push_subscriptions"
    __table_args__ = hpr_table_args()

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String(100), nullable=False, index=True)
    endpoint = Column(String(1000), nullable=False, unique=True)
    p256dh = Column(String(500), nullable=False)
    auth = Column(String(255), nullable=False)
    user_agent = Column(String(500), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    last_used_at = Column(DateTime(timezone=True), nullable=True)


class AlertRecipient(PausedPushBase):
    __tablename__ = "alert_recipients"
    __table_args__ = hpr_table_args()

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String(100), nullable=False, index=True)
    machine_no = Column(Integer, nullable=True, index=True)  # NULL = all machines
    active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class DefectAlertNotified(PausedPushBase):
    """Tracks individual defects already alerted for a machine/date/shift/hour slot."""

    __tablename__ = "defect_alert_notified"
    __table_args__ = (
        UniqueConstraint(
            "inspection_date",
            "machine_no",
            "shift",
            "hour_slot",
            "section_no",
            "cavity",
            "defect_type",
            name="uq_defect_alert_notified_key",
        ),
        hpr_table_args(),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    inspection_date = Column(Date, nullable=False, index=True)
    machine_no = Column(Integer, nullable=False, index=True)
    shift = Column(String(30), nullable=False)
    hour_slot = Column(String(20), nullable=False)
    section_no = Column(Integer, nullable=False)
    cavity = Column(String(20), nullable=False)
    defect_type = Column(String(255), nullable=False)
    alert_id = Column(
        Integer,
        ForeignKey(hpr_fk("defect_alerts.id"), ondelete="SET NULL"),
        nullable=True,
    )
    notified_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())


class DefectAlert(PausedPushBase):
    __tablename__ = "defect_alerts"
    __table_args__ = hpr_table_args()

    id = Column(Integer, primary_key=True, autoincrement=True)
    machine_no = Column(Integer, nullable=False, index=True)
    section_no = Column(Integer, nullable=False)
    cavity = Column(String(20), nullable=False)
    defect_type = Column(String(500), nullable=False)
    mould = Column(String(100), nullable=True)
    remark = Column(Text, nullable=True)
    note = Column(Text, nullable=True)
    defects_json = Column(Text, nullable=True)
    inspection_date = Column(Date, nullable=False, index=True)
    shift = Column(String(30), nullable=False)
    hour_slot = Column(String(20), nullable=False)
    sent_by = Column(String(100), nullable=False, index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())

    deliveries = relationship(
        "DefectAlertDelivery",
        back_populates="alert",
        cascade="all, delete-orphan",
    )


class DefectAlertDelivery(PausedPushBase):
    __tablename__ = "defect_alert_deliveries"
    __table_args__ = hpr_table_args()

    id = Column(Integer, primary_key=True, autoincrement=True)
    alert_id = Column(
        Integer,
        ForeignKey(hpr_fk("defect_alerts.id"), ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    user_id = Column(String(100), nullable=False, index=True)
    status = Column(String(50), nullable=False)
    error = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())

    alert = relationship("DefectAlert", back_populates="deliveries")


class HotendShiftReport(HotendBase):
    """Maps the existing ``hotend.shift_reports`` table."""

    __tablename__ = "shift_reports"
    __table_args__ = (
        UniqueConstraint("machine_no", "production_date", "shift_no", name="uq_hotend_machine_date_shift"),
        hotend_table_args(),
    )

    shift_report_id = Column(
        BigInteger().with_variant(Integer, "sqlite"),
        primary_key=True,
        autoincrement=True,
    )
    machine_no = Column(Integer, nullable=False)
    production_date = Column(Date, nullable=False)
    shift_no = Column(SmallInteger, nullable=False)
    production_shift_incharge = Column(String(20), nullable=False)
    qa_executive = Column(String(20), nullable=False)
    hotend_checker = Column(String(20), nullable=False)
    machine_operator = Column(String(20), nullable=False)
    report_status = Column(String(20), nullable=False, default="DRAFT")
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class HotendHourlyReport(HotendBase):
    """Maps the existing ``hotend.hourly_reports`` table."""

    __tablename__ = "hourly_reports"
    __table_args__ = (
        UniqueConstraint("shift_report_id", "slot_order", "changeover_seq", name="uq_hotend_hourly_slot"),
        hotend_table_args(),
    )

    hourly_report_id = Column(
        BigInteger().with_variant(Integer, "sqlite"),
        primary_key=True,
        autoincrement=True,
    )
    shift_report_id = Column(BigInteger().with_variant(Integer, "sqlite"), nullable=False)
    slot_order = Column(SmallInteger, nullable=False)
    slot_start_time = Column(DateTime(timezone=True), nullable=False)
    changeover_seq = Column(SmallInteger, nullable=False, default=0)
    job_id = Column(BigInteger().with_variant(Integer, "sqlite"), nullable=True)
    bottle_id = Column(Integer, nullable=True)
    product_name = Column(String(150), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class HotendHourlyCavity(HotendBase):
    """Maps the existing ``hotend.hourly_cavities`` table."""

    __tablename__ = "hourly_cavities"
    __table_args__ = (
        UniqueConstraint("hourly_report_id", "section_no", "cavity_position", name="uq_hotend_section_cavity"),
        hotend_table_args(),
    )

    hourly_cavity_id = Column(
        BigInteger().with_variant(Integer, "sqlite"),
        primary_key=True,
        autoincrement=True,
    )
    hourly_report_id = Column(BigInteger().with_variant(Integer, "sqlite"), nullable=False)
    section_no = Column(Integer, nullable=False)
    cavity_position = Column(String(1), nullable=False)
    mould_no = Column(String(50), nullable=True)
    weight = Column(Numeric(10, 2), nullable=True)
    remark = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class HotendHourlyDefect(HotendBase):
    """Maps the existing ``hotend.hourly_defects`` table."""

    __tablename__ = "hourly_defects"
    __table_args__ = (
        UniqueConstraint("hourly_cavity_id", "defect_id", name="uq_hotend_cavity_defect"),
        hotend_table_args(),
    )

    hourly_defect_id = Column(
        BigInteger().with_variant(Integer, "sqlite"),
        primary_key=True,
        autoincrement=True,
    )
    hourly_cavity_id = Column(BigInteger().with_variant(Integer, "sqlite"), nullable=False)
    defect_id = Column(BigInteger().with_variant(Integer, "sqlite"), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())


class HotendMachineCavityConfig(HotendBase):
    """Maps the existing ``hotend.machine_cavity_config`` table."""

    __tablename__ = "machine_cavity_config"
    __table_args__ = (
        UniqueConstraint("machine_no", "cavity_position", name="uq_hotend_machine_cavity"),
        hotend_table_args(),
    )

    config_id = Column(
        BigInteger().with_variant(Integer, "sqlite"),
        primary_key=True,
        autoincrement=True,
    )
    machine_no = Column(Integer, nullable=False)
    cavity_position = Column(String(1), nullable=False)
    is_active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
