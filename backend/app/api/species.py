from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.models.species import FishSpecies
from app.schemas.pond import GrowthStage
from app.services.species_database import species_reference_catalog


router = APIRouter(prefix="/api/species", tags=["Fish Species"])


@router.get("")
def list_species(db: Session = Depends(get_db)):
    species = (
        db.query(FishSpecies)
        .filter(FishSpecies.is_active.is_(True))
        .order_by(FishSpecies.display_name)
        .all()
    )
    return [
        {
            "id": item.id,
            "display_name": item.display_name,
            "common_name": item.common_name,
            "scientific_name": item.scientific_name,
            "water_type": item.water_type,
            "is_active": item.is_active,
        }
        for item in species
    ]


@router.get("/{species_id}/limits")
def get_species_limits(
    species_id: str,
    db: Session = Depends(get_db),
    growth_stage: GrowthStage = Query("fingerlings"),
):
    species = db.query(FishSpecies).filter(FishSpecies.id == species_id).first()
    if species is None:
        raise HTTPException(status_code=404, detail="Fish species not found.")
    return species_reference_catalog(db, species, growth_stage)
