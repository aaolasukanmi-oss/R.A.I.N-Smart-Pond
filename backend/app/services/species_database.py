import json
import logging
from functools import lru_cache
from pathlib import Path
from typing import Any

from sqlalchemy.dialects.postgresql import insert as postgresql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from app.models.species import FishSpecies, SpeciesLimit, SpeciesParameter, SpeciesSource
from app.services.growth_stage_profiles import (
    GROWTH_STAGE_PROFILES,
    adjust_growth_stage_thresholds,
)


SPECIES_DATABASE_FILE = Path(__file__).resolve().parents[2] / "data" / "fish_species_database.json"
logger = logging.getLogger("uvicorn.error")


@lru_cache(maxsize=1)
def load_species_database_file() -> dict[str, Any]:
    with SPECIES_DATABASE_FILE.open(encoding="utf-8") as seed_file:
        return json.load(seed_file)


def species_reference_catalog(
    db: Session,
    species: FishSpecies,
    growth_stage: str = "fingerlings",
) -> dict[str, Any]:
    stage_profile = GROWTH_STAGE_PROFILES[growth_stage]
    limits = (
        db.query(SpeciesLimit)
        .filter(SpeciesLimit.species_id == species.id)
        .order_by(SpeciesLimit.parameter_id)
        .all()
    )
    limit_rows = []
    for limit in limits:
        parameter = db.query(SpeciesParameter).filter(
            SpeciesParameter.id == limit.parameter_id
        ).first()
        source_rows = (
            db.query(SpeciesSource)
            .filter(
                SpeciesSource.species_id == species.id,
                SpeciesSource.id.in_(limit.source_ids or []),
            )
            .order_by(SpeciesSource.id)
            .all()
        )
        safe_min, safe_max, warn_min, warn_max = adjust_growth_stage_thresholds(
            limit.safe_min,
            limit.safe_max,
            limit.warn_min,
            limit.warn_max,
            growth_stage,
        )
        limit_rows.append({
            "species_id": limit.species_id,
            "parameter_id": limit.parameter_id,
            "parameter": {
                "id": parameter.id,
                "label": parameter.label,
                "unit": parameter.unit,
                "input_source": parameter.input_source,
                "is_derived": parameter.is_derived,
            },
            "safe_min": safe_min,
            "safe_max": safe_max,
            "warn_min": warn_min,
            "warn_max": warn_max,
            "stage_adjusted": (
                safe_min != limit.safe_min
                or safe_max != limit.safe_max
                or warn_min != limit.warn_min
                or warn_max != limit.warn_max
            ),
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
        "growth_stage": growth_stage,
        "growth_stage_label": stage_profile["label"],
        "growth_stage_size": stage_profile["size"],
        "stage_profile_note": (
            "Stage adjustments are conservative project heuristics applied to "
            "species reference values, not separate source-verified limits. TDS "
            "and turbidity remain trend-only until their sensors are calibrated."
        ),
        "limits": limit_rows,
    }


def _upsert_rows(db: Session, model, rows: list[dict[str, Any]], conflict_columns: list[str]) -> None:
    if not rows:
        return
    insert = {
        "postgresql": postgresql_insert,
        "sqlite": sqlite_insert,
    }.get(db.get_bind().dialect.name)
    if insert is None:
        raise RuntimeError(
            f"Fish species upsert is not supported for database dialect "
            f"'{db.get_bind().dialect.name}'."
        )

    statement = insert(model).values(rows)
    update_values = {
        column.name: getattr(statement.excluded, column.name)
        for column in model.__table__.columns
        if column.name not in conflict_columns
    }
    db.execute(statement.on_conflict_do_update(
        index_elements=conflict_columns,
        set_=update_values,
    ))


def seed_fish_species_database(db: Session) -> None:
    payload = load_species_database_file()
    _upsert_rows(db, FishSpecies, payload["species"], ["id"])
    _upsert_rows(db, SpeciesParameter, payload["parameters"], ["id"])
    _upsert_rows(
        db,
        SpeciesLimit,
        payload["limits"],
        ["species_id", "parameter_id"],
    )
    _upsert_rows(db, SpeciesSource, payload["sources"], ["id"])
    db.commit()
    logger.info(
        "Fish species database loaded: %d species and %d limits",
        db.query(FishSpecies).count(),
        db.query(SpeciesLimit).count(),
    )
