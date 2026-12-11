# pyrefly: ignore [missing-import]
from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    Column,
    Computed,
    Date,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from app.db.base import Base, production_fk, sqc_fk, sqc_table_args


def _autoinc_bigint():
    return BigInteger().with_variant(Integer, "sqlite")


class PackingConversionHeader(Base):
    """Header row for a Packing Conversion batch in ``sqc.packing_conversion_headers``.

    ``source_bottles`` is a PostgreSQL STORED generated column
    (``pack_size * cartons``) and must never be written by the application.
    """

    __tablename__ = "packing_conversion_headers"
    __table_args__ = (
        CheckConstraint("pack_size > 0", name="packing_conversion_headers_pack_size_check"),
        CheckConstraint("cartons > 0", name="packing_conversion_headers_cartons_check"),
        CheckConstraint(
            "status IN ('pending', 'completed')",
            name="packing_conversion_headers_status_check",
        ),
        sqc_table_args(),
    )

    id = Column(_autoinc_bigint(), primary_key=True, index=True)
    entry_date = Column(Date, nullable=False)
    batch_id = Column(String(64), nullable=False)
    bottle_id = Column(
        Integer,
        ForeignKey(production_fk("bottle_master.bottle_id")),
        nullable=False,
    )
    pack_size = Column(Integer, nullable=False)
    pack_type = Column(String(32), nullable=False)
    cartons = Column(Integer, nullable=False)
    source_bottles = Column(Integer, Computed("pack_size * cartons"), nullable=True)
    status = Column(String(16), nullable=False, default="pending")
    created_by = Column(BigInteger, nullable=True)
    updated_by = Column(BigInteger, nullable=True)
    created_at = Column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    updated_at = Column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
    )


class PackingConversionLeg(Base):
    """Conversion leg row in ``sqc.packing_conversion_legs``.

    ``repack_bottles`` (``repack_size * repack_cartons``) and
    ``balance_bottles`` (``repack_size * repack_cartons - ok_bottles - rejected_bottles``)
    are PostgreSQL STORED generated columns and must never be written.
    """

    __tablename__ = "packing_conversion_legs"
    __table_args__ = (
        UniqueConstraint("header_id", "leg_order", name="uq_packing_conversion_leg_order"),
        CheckConstraint("leg_order >= 1", name="packing_conversion_legs_leg_order_check"),
        CheckConstraint("repack_size > 0", name="packing_conversion_legs_repack_size_check"),
        CheckConstraint("repack_cartons >= 0", name="packing_conversion_legs_repack_cartons_check"),
        CheckConstraint("ok_bottles >= 0", name="packing_conversion_legs_ok_bottles_check"),
        CheckConstraint(
            "rejected_bottles >= 0",
            name="packing_conversion_legs_rejected_bottles_check",
        ),
        CheckConstraint(
            "(ok_bottles + rejected_bottles) <= (repack_size * repack_cartons)",
            name="chk_packing_conversion_leg_balance",
        ),
        sqc_table_args(),
    )

    id = Column(_autoinc_bigint(), primary_key=True, index=True)
    header_id = Column(
        _autoinc_bigint(),
        ForeignKey(sqc_fk("packing_conversion_headers.id"), ondelete="CASCADE"),
        nullable=False,
    )
    leg_order = Column(Integer, nullable=False)
    repack_size = Column(Integer, nullable=False)
    repack_type = Column(String(32), nullable=False)
    repack_cartons = Column(Integer, nullable=False, default=0)
    repack_bottles = Column(
        Integer, Computed("repack_size * repack_cartons"), nullable=True
    )
    ok_bottles = Column(Integer, nullable=False, default=0)
    rejected_bottles = Column(Integer, nullable=False, default=0)
    balance_bottles = Column(
        Integer,
        Computed("((repack_size * repack_cartons) - ok_bottles) - rejected_bottles"),
        nullable=True,
    )
    remark = Column(Text, nullable=True)
