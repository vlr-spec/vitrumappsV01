# pyrefly: ignore [missing-import]
from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    Column,
    Date,
    DateTime,
    ForeignKey,
    Identity,
    Integer,
    String,
    Text,
    func,
)
from app.db.base import Base, production_fk, sqc_table_args


def _autoinc_bigint():
    return BigInteger().with_variant(Integer, "sqlite")


class PdiEntry(Base):
    """PDI entry row in ``sqc.pdi``."""

    __tablename__ = "pdi"
    __table_args__ = (
        CheckConstraint(
            "status IN ('Pending', 'Completed')",
            name="pdi_status_check",
        ),
        sqc_table_args(),
    )

    id = Column(_autoinc_bigint(), Identity(always=True), primary_key=True, index=True)
    entry_id = Column(String, nullable=False, index=True)
    pdi_date = Column(Date, nullable=False)
    batch_id = Column(String, nullable=True)
    bottle_id = Column(
        Integer,
        ForeignKey(production_fk("bottle_master.bottle_id")),
        nullable=True,
    )
    pack_size = Column(String, nullable=True)
    pack_type = Column(String, nullable=True)
    cartons = Column(Integer, nullable=True)
    bottles = Column(Integer, nullable=True)
    resorting_date = Column(Date, nullable=True)
    ok_qty = Column(Integer, nullable=True)
    rejected = Column(Integer, nullable=True)
    balance = Column(Integer, nullable=True)
    remarks = Column(Text, nullable=True)
    status = Column(String, nullable=False, default="Pending")
    created_at = Column(DateTime(timezone=False), nullable=True, server_default=func.now())
    updated_at = Column(
        DateTime(timezone=False),
        nullable=True,
        server_default=func.now(),
        onupdate=func.now(),
    )
