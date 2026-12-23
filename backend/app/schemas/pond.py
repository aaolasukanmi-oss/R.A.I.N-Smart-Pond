from datetime import date, datetime
from pydantic import BaseModel, Field
from typing import Literal, Optional

GrowthStage = Literal[
    "hatchlings_swim_up_fry",
    "fry",
    "fingerlings",
    "post_fingerlings",
    "juveniles",
    "post_juveniles_melange",
    "table_size",
    "jumbo_size",
    "broodstock",
]

class MonitoringSystemCreate(BaseModel):
    system_id_code: str  # e.g., SYS-WQM-01
    monitoring_frequency: str = "Per hour"  # "Per minute", "Per hour", "Per day"

class MonitoringSystemResponse(BaseModel):
    """A monitoring system, never including its ingest secret (api_key)."""

    id: int
    system_id_code: str
    farm_id: int
    monitoring_frequency: str
    is_active: int
    last_ping: Optional[datetime]
    created_at: datetime

    class Config:
        from_attributes = True


class PondStockingInput(BaseModel):
    species_id: str
    quantity: int = Field(gt=0, strict=True)
    average_weight_g: float = Field(gt=0, strict=True, allow_inf_nan=False)
    stocking_date: Optional[datetime] = None


class PondStockingResponse(BaseModel):
    id: int
    species_id: str
    species_name: str
    quantity: int
    average_weight_g: float
    stocking_date: datetime

    class Config:
        from_attributes = True


class PondCreate(BaseModel):
    pond_id_code: str  # e.g., POND-001
    name: str
    growth_stage: GrowthStage = "fingerlings"
    stocking: Optional[list[PondStockingInput]] = None
    species_id: Optional[str] = None
    fish_species: Optional[str] = None
    monitoring_system_id: Optional[int] = None
    manager_id: Optional[int] = None
    farmer_id: Optional[int] = None

class PondUpdate(BaseModel):
    name: Optional[str] = None
    growth_stage: GrowthStage = "fingerlings"
    stocking: Optional[list[PondStockingInput]] = None
    species_id: Optional[str] = None
    fish_species: Optional[str] = None
    monitoring_system_id: Optional[int] = None
    manager_id: Optional[int] = None
    farmer_id: Optional[int] = None
    pond_status: Optional[str] = None  # "Active" or "Inactive"

class PondResponse(BaseModel):
    id: int
    pond_id_code: str
    name: str
    farm_id: int
    fish_species: str
    growth_stage: GrowthStage
    stocking: list[PondStockingResponse] = Field(default_factory=list)
    species_id: Optional[str]
    monitoring_system_id: Optional[int]
    manager_id: Optional[int]
    farmer_id: Optional[int]
    pond_status: str
    health_status: str
    do_probe_calibrated_at: Optional[date] = None
    kit_calibrated_at: Optional[date] = None
    recalibrate_days: Optional[int] = None
    calibration_updated_at: Optional[datetime] = None
    registration_date: datetime

    class Config:
        from_attributes = True

class PondCalibrationUpdate(BaseModel):
    """Partial update of a pond's probe calibration record.

    A field left out of the request keeps its stored value; a field sent as
    null clears it. recalibrate_days is bounded so a typo cannot schedule the
    next calibration years away.
    """

    do_probe_calibrated_at: Optional[date] = None
    kit_calibrated_at: Optional[date] = None
    recalibrate_days: Optional[int] = Field(default=None, ge=1, le=365)


class PondCalibrationResponse(BaseModel):
    """What the API stored for a pond, plus the due dates derived from it.

    is_persisted is always true here: the flag exists so the dashboard can drop
    its "local record only" warning on an explicit server statement rather than
    on a successful-looking response.
    """

    pond_id: int
    do_probe_calibrated_at: Optional[date] = None
    kit_calibrated_at: Optional[date] = None
    recalibrate_days: int = 90
    calibration_updated_at: Optional[datetime] = None
    do_probe_next_due: Optional[date] = None
    kit_next_due: Optional[date] = None
    is_persisted: bool = True
