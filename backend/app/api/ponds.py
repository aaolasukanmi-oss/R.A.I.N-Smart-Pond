import secrets
from datetime import date, datetime, timedelta, timezone
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel
from sqlalchemy.orm import Session
from typing import List, Optional, Sequence
from app.core.database import get_db
from app.core.security import get_current_user, require_admin
from app.models.user import User
from app.models.pond import Farm, Pond, MonitoringSystem, PondStocking
from app.models.species import FishSpecies
from app.schemas.pond import (
    MonitoringSystemCreate,
    MonitoringSystemResponse,
    PondCalibrationResponse,
    PondCalibrationUpdate,
    PondCreate,
    PondStockingInput,
    PondUpdate,
    PondResponse
)
from app.services.assessment_engine import evaluate_pond_health
from app.services.assessment_engine import (
    overall_pond_health_status,
    pond_parameter_assessments,
)
from app.services.pond_explanation import build_pond_explanation

router = APIRouter(prefix="/api/ponds", tags=["Pond & Monitoring System Management"])


class PondExplanation(BaseModel):
    summary: str
    issues: List[str]
    suggestions: List[str]


def _can_access_pond(db: Session, user: User, pond: Pond) -> bool:
    if user.role == "admin":
        return user.farm_id == pond.farm_id or db.query(Farm.id).filter(
            Farm.id == pond.farm_id,
            Farm.admin_id == user.id,
        ).first() is not None
    if user.farm_id is not None and user.farm_id != pond.farm_id:
        return False
    if user.role == "farmer":
        return pond.farmer_id == user.id
    if user.role == "manager":
        return pond.manager_id == user.id
    return False


@router.get("/{id}/explain", response_model=PondExplanation)
def explain_pond(
    id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    pond = db.query(Pond).filter(Pond.id == id).first()
    if pond is None or not _can_access_pond(db, current_user, pond):
        raise HTTPException(status_code=404, detail="Pond not found.")

    parameters = pond_parameter_assessments(
        db,
        pond.id,
        pond.species_id,
        now=datetime.now(timezone.utc),
        growth_stage=pond.growth_stage,
    )
    rule_status = overall_pond_health_status([
        parameter["status"]
        for parameter in parameters
        if parameter["status"] is not None
    ])
    return build_pond_explanation(
        pond.name,
        rule_status,
        parameters,
        has_species_limits=bool(parameters),
    )


def _calibration_next_due(calibrated_at: Optional[date], days: int) -> Optional[date]:
    if calibrated_at is None:
        return None
    return calibrated_at + timedelta(days=days)


def _calibration_payload(pond: Pond) -> PondCalibrationResponse:
    """The stored calibration record plus the due dates derived from it."""
    days = pond.recalibrate_days or 90
    return PondCalibrationResponse(
        pond_id=pond.id,
        do_probe_calibrated_at=pond.do_probe_calibrated_at,
        kit_calibrated_at=pond.kit_calibrated_at,
        recalibrate_days=days,
        calibration_updated_at=pond.calibration_updated_at,
        do_probe_next_due=_calibration_next_due(pond.do_probe_calibrated_at, days),
        kit_next_due=_calibration_next_due(pond.kit_calibrated_at, days),
        is_persisted=True,
    )


def _load_accessible_pond(db: Session, user: User, pond_id: int) -> Pond:
    """The pond, or a 404. Missing and not-yours answer alike on purpose, so
    a pond id cannot be probed for existence."""
    pond = db.query(Pond).filter(Pond.id == pond_id).first()
    if pond is None or not _can_access_pond(db, user, pond):
        raise HTTPException(status_code=404, detail="Pond not found.")
    return pond


@router.get("/{pond_id}/calibration", response_model=PondCalibrationResponse)
def get_pond_calibration(
    pond_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """The persisted probe calibration record for one pond."""
    return _calibration_payload(_load_accessible_pond(db, current_user, pond_id))


@router.put("/{pond_id}/calibration", response_model=PondCalibrationResponse)
def update_pond_calibration(
    pond_id: int,
    payload: PondCalibrationUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Record when the DO probe and the pH / ammonia kit were last calibrated.

    Same access rule as reading the pond: whoever may see a pond may record its
    calibration. Omitted fields keep their stored value; an explicit null clears
    one.
    """
    pond = _load_accessible_pond(db, current_user, pond_id)
    update_data = payload.model_dump(exclude_unset=True)
    if not update_data:
        return _calibration_payload(pond)

    # A calibration cannot have happened in the future. One day of tolerance
    # covers the UTC offset of someone recording today's local date.
    latest_allowed = datetime.now(timezone.utc).date() + timedelta(days=1)
    for field in ("do_probe_calibrated_at", "kit_calibrated_at"):
        value = update_data.get(field)
        if value is not None and value > latest_allowed:
            raise HTTPException(
                status_code=422,
                detail="Calibration dates cannot be in the future.",
            )

    if update_data.get("recalibrate_days") is not None:
        pond.recalibrate_days = update_data["recalibrate_days"]
    for field in ("do_probe_calibrated_at", "kit_calibrated_at"):
        if field in update_data:
            setattr(pond, field, update_data[field])
    pond.calibration_updated_at = datetime.now(timezone.utc)

    db.commit()
    db.refresh(pond)
    return _calibration_payload(pond)


def _resolve_pond_species(
    db: Session,
    species_id: Optional[str],
    legacy_species_name: Optional[str] = None,
) -> Optional[FishSpecies]:
    if species_id:
        species = db.query(FishSpecies).filter(FishSpecies.id == species_id).first()
        if species is None:
            raise HTTPException(status_code=400, detail="Choose a valid fish species.")
        return species

    if legacy_species_name:
        species = db.query(FishSpecies).filter(
            FishSpecies.display_name.ilike(legacy_species_name.strip())
        ).first()
        if species is None:
            raise HTTPException(status_code=400, detail="Choose a valid fish species.")
        return species
    return None


def _resolve_stocking(
    db: Session,
    entries: Sequence[PondStockingInput],
) -> tuple[list[PondStocking], list[FishSpecies]]:
    stocking = []
    species_rows = []
    for entry in entries:
        species = _resolve_pond_species(db, entry.species_id)
        if species is None:
            raise HTTPException(status_code=400, detail="Choose a valid fish species.")
        species_rows.append(species)
        stocking.append(PondStocking(
            species_id=species.id,
            quantity=entry.quantity,
            average_weight_g=entry.average_weight_g,
            stocking_date=entry.stocking_date or datetime.now(timezone.utc),
        ))
    return stocking, species_rows


def _legacy_stocking_entry(species: Optional[FishSpecies]) -> list[PondStocking]:
    if species is None:
        return []
    return [PondStocking(
        species_id=species.id,
        quantity=0,
        average_weight_g=0,
    )]


# --- MONITORING SYSTEM ENDPOINTS (Phase 5) ---

@router.post("/systems", response_model=MonitoringSystemResponse)
def register_monitoring_system(
    payload: MonitoringSystemCreate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin)
):
    system_id_code = payload.system_id_code.strip().upper()
    # 1. Check if ANY admin has already claimed this ESP Device ID
    existing = db.query(MonitoringSystem).filter(
        MonitoringSystem.system_id_code == system_id_code
    ).first()

    if existing:
        if existing.farm_id == admin.farm_id:
            raise HTTPException(
                status_code=400,
                detail=f"Device '{payload.system_id_code}' is already registered on your farm."
            )
        else:
            raise HTTPException(
                status_code=403,
                detail=f"Access Denied: ESP Device '{payload.system_id_code}' is already locked to another farm."
            )

    new_system = MonitoringSystem(
        system_id_code=system_id_code,
        monitoring_frequency=payload.monitoring_frequency,
        farm_id=admin.farm_id,
        api_key=secrets.token_urlsafe(32)
    )
    db.add(new_system)
    db.commit()
    db.refresh(new_system)
    return new_system

@router.get("/systems", response_model=List[MonitoringSystemResponse])
def list_monitoring_systems(
    db: Session = Depends(get_db),
    current_admin: User = Depends(require_admin)
):
    return db.query(MonitoringSystem).filter(
        MonitoringSystem.farm_id == current_admin.farm_id
    ).all()

# --- POND MANAGEMENT & ROLE ASSIGNMENT ENDPOINTS (Phases 3 & 4) ---

@router.post("/", response_model=PondResponse, status_code=status.HTTP_201_CREATED)
def create_pond(
    payload: PondCreate,
    db: Session = Depends(get_db),
    current_admin: User = Depends(require_admin)
):
    farm = db.query(Farm).filter(Farm.admin_id == current_admin.id).first()
    if not farm:
        raise HTTPException(status_code=404, detail="Farm profile not found for admin")

    pond_id_code = payload.pond_id_code.strip().upper()
    if not pond_id_code or db.query(Pond.id).filter(Pond.pond_id_code == pond_id_code).first() is not None:
        raise HTTPException(status_code=400, detail="A pond with this unique ID already exists.")
    if payload.stocking is not None:
        stocking, stocking_species = _resolve_stocking(db, payload.stocking)
        species = stocking_species[0] if stocking_species else None
    else:
        species = _resolve_pond_species(db, payload.species_id, payload.fish_species)
        stocking = _legacy_stocking_entry(species)

    if payload.monitoring_system_id:
        system = db.query(MonitoringSystem).filter(
            MonitoringSystem.id == payload.monitoring_system_id,
            MonitoringSystem.farm_id == farm.id
        ).first()
        if not system:
            raise HTTPException(
                status_code=403,
                detail="Invalid monitoring system or device belongs to another farm."
            )
    if payload.manager_id:
        manager = db.query(User).filter(
            User.id == payload.manager_id,
            User.role == "manager",
            User.farm_id == farm.id,
        ).first()
        if not manager:
            raise HTTPException(status_code=400, detail="Invalid manager assignment.")
    if payload.farmer_id:
        farmer = db.query(User).filter(
            User.id == payload.farmer_id,
            User.role == "farmer",
            User.farm_id == farm.id,
        ).first()
        if not farmer:
            raise HTTPException(status_code=400, detail="Invalid farmer assignment.")

    new_pond = Pond(
        pond_id_code=pond_id_code,
        name=payload.name.strip(),
        farm_id=farm.id,
        fish_species=species.display_name if species else "",
        growth_stage=payload.growth_stage,
        species_id=species.id if species else None,
        monitoring_system_id=payload.monitoring_system_id,
        manager_id=payload.manager_id,
        farmer_id=payload.farmer_id
    )
    new_pond.stocking = stocking
    db.add(new_pond)
    db.commit()
    db.refresh(new_pond)
    return new_pond
@router.get("/", response_model=List[PondResponse])
def get_accessible_ponds(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """Returns all ponds for Admin, or only assigned ponds for Manager and Farmer."""
    if current_user.role == "admin":
        farm = db.query(Farm).filter(Farm.admin_id == current_user.id).first()
        ponds = db.query(Pond).filter(Pond.farm_id == farm.id).all() if farm else []
    elif current_user.role == "manager":
        ponds = db.query(Pond).filter(
            Pond.manager_id == current_user.id,
            Pond.farm_id == current_user.farm_id,
        ).all()
    elif current_user.role == "farmer":
        ponds = db.query(Pond).filter(
            Pond.farmer_id == current_user.id,
            Pond.farm_id == current_user.farm_id,
        ).all()
    else:
        ponds = []

    for pond in ponds:
        evaluate_pond_health(pond, db, record_repeated_assessment=False)
    return ponds

@router.patch("/{pond_id}", response_model=PondResponse)
def update_pond_assignments(
    pond_id: int,
    payload: PondUpdate,
    db: Session = Depends(get_db),
    current_admin: User = Depends(require_admin)
):
    pond = db.query(Pond).filter(Pond.id == pond_id).first()
    if not pond or pond.farm_id != current_admin.farm_id:
        raise HTTPException(status_code=404, detail="Pond not found.")

    update_data = payload.model_dump(exclude_unset=True)
    stocking_changed = "stocking" in update_data
    if stocking_changed:
        update_data.pop("stocking")
        stocking, stocking_species = _resolve_stocking(db, payload.stocking or [])
        pond.stocking = stocking
        species = stocking_species[0] if stocking_species else None
        update_data["species_id"] = species.id if species else None
        update_data["fish_species"] = species.display_name if species else ""
    elif "species_id" in update_data or "fish_species" in update_data:
        species = _resolve_pond_species(
            db,
            update_data.get("species_id"),
            update_data.get("fish_species"),
        )
        update_data["species_id"] = species.id if species else None
        update_data["fish_species"] = species.display_name if species else ""
        if species is None:
            pond.stocking = []
        elif not any(entry.species_id == species.id for entry in pond.stocking):
            pond.stocking = _legacy_stocking_entry(species)
    if "manager_id" in update_data and update_data["manager_id"] is not None:
        manager = db.query(User).filter(
            User.id == update_data["manager_id"],
            User.role == "manager",
            User.farm_id == current_admin.farm_id,
        ).first()
        if not manager:
            raise HTTPException(status_code=400, detail="Invalid manager assignment.")
    if "farmer_id" in update_data and update_data["farmer_id"] is not None:
        farmer = db.query(User).filter(
            User.id == update_data["farmer_id"],
            User.role == "farmer",
            User.farm_id == current_admin.farm_id,
        ).first()
        if not farmer:
            raise HTTPException(status_code=400, detail="Invalid farmer assignment.")
    if "monitoring_system_id" in update_data and update_data["monitoring_system_id"] is not None:
        system = db.query(MonitoringSystem).filter(
            MonitoringSystem.id == update_data["monitoring_system_id"],
            MonitoringSystem.farm_id == current_admin.farm_id,
        ).first()
        if not system:
            raise HTTPException(status_code=400, detail="Invalid monitoring system.")
    for key, value in update_data.items():
        setattr(pond, key, value)

    db.commit()
    db.refresh(pond)
    if stocking_changed or "species_id" in update_data or "growth_stage" in update_data:
        evaluate_pond_health(pond, db)
        db.refresh(pond)
    return pond

@router.get("/staff", tags=["Authentication & Role Management"])
def list_farm_staff(
    db: Session = Depends(get_db),
    current_admin: User = Depends(require_admin)
):
    """Allows Admin to view only Managers and Farmers on this farm."""
    staff = db.query(User).filter(
        User.farm_id == current_admin.farm_id,
        User.role.in_(["manager", "farmer"]),
    ).all()
    return [{"id": s.id, "full_name": s.full_name, "username": s.username, "role": s.role} for s in staff]