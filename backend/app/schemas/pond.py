from datetime import datetime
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
    id: int
    system_id_code: str
    api_key: str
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
    registration_date: datetime

    class Config:
        from_attributes = True