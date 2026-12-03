from sqlalchemy import Column, Integer, String, ForeignKey, DateTime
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
    species_id = Column(String, ForeignKey("fish_species.id"), nullable=True, index=True)
    monitoring_system_id = Column(Integer, ForeignKey("monitoring_systems.id"), nullable=True)
    manager_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    farmer_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    pond_status = Column(String, default="Active")  # "Active" or "Inactive"
    health_status = Column(String, default="DATA UNAVAILABLE")  # SAFE, ALERT, ENDANGERED, DATA UNAVAILABLE
    registration_date = Column(DateTime, default=lambda: datetime.now(timezone.utc))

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