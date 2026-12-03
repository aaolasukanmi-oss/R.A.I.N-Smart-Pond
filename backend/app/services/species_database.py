import json
import logging
from functools import lru_cache
from pathlib import Path
from typing import Any

from sqlalchemy.dialects.postgresql import insert as postgresql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from app.models.species import FishSpecies, SpeciesLimit, SpeciesParameter, SpeciesSource


SPECIES_DATABASE_FILE = Path(__file__).resolve().parents[2] / "data" / "fish_species_database.json"
logger = logging.getLogger("uvicorn.error")


@lru_cache(maxsize=1)
def load_species_database_file() -> dict[str, Any]:
    with SPECIES_DATABASE_FILE.open(encoding="utf-8") as seed_file:
        return json.load(seed_file)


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
