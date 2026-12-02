from sqlalchemy import Column, Integer, String, Float, Boolean, ForeignKey, DateTime, Text, JSON, UniqueConstraint
from datetime import datetime, timezone
from app.core.database import Base

class FishReferenceRange(Base):
    __tablename__ = "fish_reference_ranges"
    __table_args__ = (
        UniqueConstraint("species", "parameter_name", name="uq_fish_reference_species_parameter"),
    )

    id = Column(Integer, primary_key=True, index=True)
    species = Column(String, index=True, nullable=False)  # "Catfish" or "Tilapia"
    parameter_name = Column(String, nullable=False)
    unit = Column(String, nullable=False)
    input_method = Column(String, nullable=False)  # "sensor" or "manual"
    has_thresholds = Column(Boolean, default=True)  # False for uncalibrated Conductivity & Turbidity
    min_acceptable = Column(Float, nullable=True)
    max_acceptable = Column(Float, nullable=True)
    optimal_min = Column(Float, nullable=True)
    optimal_max = Column(Float, nullable=True)
    warning_low = Column(Float, nullable=True)
    warning_high = Column(Float, nullable=True)
    critical_low = Column(Float, nullable=True)
    critical_high = Column(Float, nullable=True)
    safe_min = Column(Float, nullable=True)
    safe_max = Column(Float, nullable=True)
    warning_min = Column(Float, nullable=True)
    warning_max = Column(Float, nullable=True)
    reference_text = Column(Text, nullable=True)
    design_note = Column(Text, nullable=True)
    reason_warning = Column(Text, nullable=True)
    reason_danger = Column(Text, nullable=True)
    suggested_action = Column(Text, nullable=True)
    sources = Column(JSON, nullable=True)
    profile_status = Column(String, nullable=True)
    reference_values_pending = Column(Boolean, default=False, nullable=False)
    approval_note = Column(Text, nullable=True)
    parameter_approval_note = Column(Text, nullable=True)

class SensorReading(Base):
    __tablename__ = "sensor_readings"

    id = Column(Integer, primary_key=True, index=True)
    pond_id = Column(Integer, ForeignKey("ponds.id"), nullable=False)
    monitoring_system_id = Column(Integer, ForeignKey("monitoring_systems.id"), nullable=True)  # Nullable for manual entries
    parameter_name = Column(String, nullable=False)
    value = Column(Float, nullable=False)
    unit = Column(String, nullable=False)
    source_type = Column(String, default="sensor")  # "sensor" or "manual"
    is_demo = Column(Boolean, default=False)
    timestamp = Column(DateTime, default=lambda: datetime.now(timezone.utc))

class PondAssessment(Base):
    __tablename__ = "pond_assessments"

    id = Column(Integer, primary_key=True, index=True)
    pond_id = Column(Integer, ForeignKey("ponds.id"), nullable=False)
    status = Column(String, nullable=False)  # SAFE, ALERT, ENDANGERED, DATA UNAVAILABLE
    affected_parameter = Column(String, nullable=True)
    measured_value = Column(Float, nullable=True)
    problem_description = Column(Text, nullable=True)
    possible_effect = Column(Text, nullable=True)
    suggested_solution = Column(Text, nullable=True)
    assessed_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))

class Notification(Base):
    __tablename__ = "notifications"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    pond_id = Column(Integer, ForeignKey("ponds.id"), nullable=False)
    severity = Column(String, nullable=False)  # ALERT or ENDANGERED
    affected_parameter = Column(String, nullable=False)
    actual_reading = Column(String, nullable=False)
    recommended_range = Column(String, nullable=False)
    possible_problem = Column(Text, nullable=False)
    proposed_solution = Column(Text, nullable=False)
    reading_source = Column(String, nullable=True)
    reading_timestamp = Column(DateTime(timezone=True), nullable=True)
    is_read = Column(Boolean, default=False)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))

class HistoricalRecord(Base):
    __tablename__ = "historical_records"

    id = Column(Integer, primary_key=True, index=True)
    pond_id = Column(Integer, ForeignKey("ponds.id"), nullable=False)
    previous_status = Column(String, nullable=False)
    new_status = Column(String, nullable=False)
    abnormal_parameters = Column(String, nullable=True)
    proposed_solutions = Column(Text, nullable=True)
    corrective_action_taken = Column(Text, nullable=True)
    detected_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    resolved_at = Column(DateTime, nullable=True)

class FishGrowthRecord(Base):
    __tablename__ = "fish_growth_records"

    id = Column(Integer, primary_key=True, index=True)
    pond_id = Column(Integer, ForeignKey("ponds.id"), nullable=False)
    recorded_by_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    average_weight_g = Column(Float, nullable=False)
    estimated_count = Column(Integer, nullable=True)
    feeding_rate_kg = Column(Float, nullable=True)
    notes = Column(Text, nullable=True)
    recorded_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))