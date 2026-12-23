from sqlalchemy import Column, Date, Integer, String, ForeignKey, DateTime, Float
from sqlalchemy.orm import relationship
from datetime import datetime, timezone
from app.core.database import Base

class Farm(Base):
    __tablename__ = "farms"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, nullable=False)
    location = Column(String, nullable=True)
    admin_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))

class Pond(Base):
    __tablename__ = "ponds"

    id = Column(Integer, primary_key=True, index=True)
    pond_id_code = Column(String, unique=True, index=True, nullable=False)  # e.g., POND-001
    name = Column(String, nullable=False)
    farm_id = Column(Integer, ForeignKey("farms.id"), nullable=False)
    fish_species = Column(String, nullable=False, default="")
    growth_stage = Column(
        String,
        nullable=False,
        default="fingerlings",
        server_default="fingerlings",
    )
    species_id = Column(String, ForeignKey("fish_species.id"), nullable=True, index=True)
    monitoring_system_id = Column(Integer, ForeignKey("monitoring_systems.id"), nullable=True)
    manager_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    farmer_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    pond_status = Column(String, default="Active")  # "Active" or "Inactive"
    health_status = Column(String, default="DATA UNAVAILABLE")  # SAFE, ALERT, ENDANGERED, DATA UNAVAILABLE
    registration_date = Column(DateTime, default=lambda: datetime.now(timezone.utc))

    # Probe calibration record. Dates only (no time): a calibration is a day's
    # work, and a timestamp would imply a precision the record does not have.
    do_probe_calibrated_at = Column(Date, nullable=True)
    kit_calibrated_at = Column(Date, nullable=True)
    recalibrate_days = Column(Integer, nullable=False, default=90, server_default="90")
    calibration_updated_at = Column(DateTime(timezone=True), nullable=True)

    stocking = relationship(
        "PondStocking",
        back_populates="pond",
        cascade="all, delete-orphan",
        order_by="PondStocking.stocking_date.desc()",
    )


class PondStocking(Base):
    """A species batch stocked into a pond."""

    __tablename__ = "pond_stockings"

    id = Column(Integer, primary_key=True, index=True)
    pond_id = Column(Integer, ForeignKey("ponds.id"), nullable=False, index=True)
    species_id = Column(String, ForeignKey("fish_species.id"), nullable=False)
    quantity = Column(Integer, nullable=False)
    average_weight_g = Column(Float, nullable=False)
    stocking_date = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
    )
    created_at = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
    )

    pond = relationship("Pond", back_populates="stocking")
    species = relationship("FishSpecies")

    @property
    def species_name(self) -> str:
        return self.species.display_name if self.species else self.species_id


class MonitoringSystem(Base):
    __tablename__ = "monitoring_systems"

    id = Column(Integer, primary_key=True, index=True)
    system_id_code = Column(String, unique=True, index=True, nullable=False)  # e.g., SYS-WQM-01
    api_key = Column(String, unique=True, nullable=False)
    farm_id = Column(Integer, ForeignKey("farms.id"), nullable=False)
    monitoring_frequency = Column(String, default="Per hour")  # "Per minute", "Per hour", "Per day"
    is_active = Column(Integer, default=1)
    last_ping = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))