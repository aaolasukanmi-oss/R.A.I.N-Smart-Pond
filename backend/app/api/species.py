from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.models.species import FishSpecies, SpeciesLimit, SpeciesParameter, SpeciesSource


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
def get_species_limits(species_id: str, db: Session = Depends(get_db)):
    species = db.query(FishSpecies).filter(FishSpecies.id == species_id).first()
    if species is None:
        raise HTTPException(status_code=404, detail="Fish species not found.")

    limits = (
        db.query(SpeciesLimit)
        .filter(SpeciesLimit.species_id == species_id)
        .order_by(SpeciesLimit.parameter_id)
        .all()
    )
    result = []
    for limit in limits:
        parameter = db.query(SpeciesParameter).filter(
            SpeciesParameter.id == limit.parameter_id
        ).first()
        source_rows = (
            db.query(SpeciesSource)
            .filter(
                SpeciesSource.species_id == species_id,
                SpeciesSource.id.in_(limit.source_ids or []),
            )
            .order_by(SpeciesSource.id)
            .all()
        )
        result.append({
            "species_id": limit.species_id,
            "parameter_id": limit.parameter_id,
            "parameter": {
                "id": parameter.id,
                "label": parameter.label,
                "unit": parameter.unit,
                "input_source": parameter.input_source,
                "is_derived": parameter.is_derived,
            },
            "safe_min": limit.safe_min,
            "safe_max": limit.safe_max,
            "warn_min": limit.warn_min,
            "warn_max": limit.warn_max,
            "reference": limit.reference,
            "design_note": limit.design_note,
            "reason_warning": limit.reason_warning,
            "reason_danger": limit.reason_danger,
            "suggested_action": limit.suggested_action,
            "source_ids": limit.source_ids,
            "sources": [
                {
                    "id": source.id,
                    "species_id": source.species_id,
                    "title": source.title,
                    "url": source.url,
                    "note": source.note,
                }
                for source in source_rows
            ],
        })

    return {
        "species": {
            "id": species.id,
            "display_name": species.display_name,
            "common_name": species.common_name,
            "scientific_name": species.scientific_name,
            "water_type": species.water_type,
            "is_active": species.is_active,
        },
        "limits": result,
    }
