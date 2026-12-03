from pydantic import BaseModel
from datetime import datetime
from typing import Optional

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

class PondCreate(BaseModel):
    pond_id_code: str  # e.g., POND-001
    name: str
    species_id: Optional[str] = None
    fish_species: Optional[str] = None
    monitoring_system_id: Optional[int] = None
    manager_id: Optional[int] = None
    farmer_id: Optional[int] = None

class PondUpdate(BaseModel):
    name: Optional[str] = None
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
    species_id: Optional[str]
    monitoring_system_id: Optional[int]
    manager_id: Optional[int]
    farmer_id: Optional[int]
    pond_status: str
    health_status: str
    registration_date: datetime

    class Config:
        from_attributes = True