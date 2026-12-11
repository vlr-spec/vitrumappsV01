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
    func,
)
from app.db.base import Base, hpr_fk, production_fk, sqc_fk, sqc_table_args


def _autoinc_bigint():
    return BigInteger().with_variant(Integer, "sqlite")


class ReturnedStockHeader(Base):
    """Header row for Returned Stock (RFC) in ``sqc.returned_stock_headers``.

    ``bottles`` (``pack_size * cartons``) and ``balance_cartons``
    (``cartons - ok_cartons - rejected_cartons``) are PostgreSQL STORED generated
    columns and must never be written by the application.
    """

    __tablename__ = "returned_stock_headers"
    __table_args__ = (
        CheckConstraint("pack_size > 0", name="returned_stock_headers_pack_size_check"),
        CheckConstraint("cartons > 0", name="returned_stock_headers_cartons_check"),
        CheckConstraint("ok_cartons >= 0", name="returned_stock_headers_ok_cartons_check"),
        CheckConstraint(
            "rejected_cartons >= 0",
            name="returned_stock_headers_rejected_cartons_check",
        ),
        CheckConstraint(
            "(ok_cartons + rejected_cartons) <= cartons",
            name="chk_returned_stock_balance",
        ),
        CheckConstraint(
            "status IN ('pending', 'completed')",
            name="returned_stock_headers_status_check",
        ),
        sqc_table_args(),
    )

    id = Column(_autoinc_bigint(), primary_key=True, index=True)
    entry_id = Column(String, nullable=False, index=True)
    entry_date = Column(Date, nullable=False)
    batch_id = Column(String(64), nullable=True)
    bottle_id = Column(
        Integer,
        ForeignKey(production_fk("bottle_master.bottle_id")),
        nullable=False,
    )
    pack_size = Column(Integer, nullable=False)
    pack_type = Column(String(32), nullable=True)
    cartons = Column(Integer, nullable=False)
    bottles = Column(Integer, Computed("pack_size * cartons"), nullable=True)
    resorting_date = Column(Date, nullable=False)
    ok_cartons = Column(Integer, nullable=False, default=0)
    rejected_cartons = Column(Integer, nullable=False, default=0)
    balance_cartons = Column(
        Integer,
        Computed("cartons - ok_cartons - rejected_cartons"),
        nullable=True,
    )
    remarks = Column(Text, nullable=True)
    status = Column(String(16), nullable=False, default="pending")
    created_at = Column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    updated_at = Column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
    )


class ReturnedStockDefect(Base):
    """Association row in ``sqc.returned_stock_defects``."""

    __tablename__ = "returned_stock_defects"
    __table_args__ = (sqc_table_args(),)

    header_id = Column(
        _autoinc_bigint(),
        ForeignKey(sqc_fk("returned_stock_headers.id"), ondelete="CASCADE"),
        primary_key=True,
    )
    defect_id = Column(
        Integer,
        ForeignKey(hpr_fk("defect_master.defect_id"), ondelete="RESTRICT"),
        primary_key=True,
    )
