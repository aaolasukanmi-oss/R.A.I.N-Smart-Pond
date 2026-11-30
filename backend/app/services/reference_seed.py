import json
from pathlib import Path
from typing import Any

from sqlalchemy.orm import Session

from app.models.monitoring import FishReferenceRange


THRESHOLD_FILE = Path(__file__).resolve().parents[1] / "data" / "thresholds_catfish_tilapia.json"
PARAMETERS = {
    "temperature_c": ("Temperature", "°C", "sensor"),
    "ph": ("pH", "pH", "sensor"),
    "dissolved_oxygen_mg_l": ("Dissolved oxygen", "mg/L", "manual"),
    "ammonia_nh3n_mg_l": ("Ammonia, total", "mg/L", "manual"),
    "ammonia_un_ionized_nh3_mg_l": ("Ammonia, total", "mg/L", "manual"),
    "conductivity_us_cm": ("Conductivity", "µS/cm", "sensor"),
    "turbidity": ("Turbidity", "sensor index", "sensor"),
    "tds_ppm": ("TDS (ppm)", "ppm", "sensor"),
}
SPECIES_NAMES = {"catfish": "Catfish", "tilapia": "Tilapia"}


def _source_records(reference_text: str, sources: dict[str, Any]) -> list[dict[str, str]]:
    return [
        {"key": key, **source}
        for key, source in sources.items()
        if f"{key}:" in reference_text
    ]


def _profile_rows() -> list[dict[str, Any]]:
    with THRESHOLD_FILE.open(encoding="utf-8") as threshold_file:
        payload = json.load(threshold_file)

    rows = []
    for species_id, species_name in SPECIES_NAMES.items():
        profile = payload["profiles"][species_id]
        for parameter_id, parameter in profile["parameters"].items():
            parameter_name, unit, input_method = PARAMETERS[parameter_id]
            is_pending = species_id == "tilapia"
            thresholds = parameter if species_id == "catfish" else {}
            safe = thresholds.get("safe") or {}
            warning = thresholds.get("warning") or {}
            reference_text = (
                "Reference values pending supervisor review."
                if is_pending
                else parameter.get("reference", "")
            )
            design_note = (
                "Tilapia limits are not active until reviewed and approved."
                if is_pending
                else parameter.get("design_note")
            )

            rows.append({
                "species": species_name,
                "parameter_name": parameter_name,
                "unit": parameter.get("unit", unit),
                "input_method": input_method,
                "has_thresholds": bool(safe or warning) and not is_pending,
                "min_acceptable": warning.get("min"),
                "max_acceptable": warning.get("max"),
                "optimal_min": safe.get("min"),
                "optimal_max": safe.get("max"),
                "warning_low": warning.get("min"),
                "warning_high": warning.get("max"),
                "critical_low": warning.get("min"),
                "critical_high": warning.get("max"),
                "safe_min": safe.get("min"),
                "safe_max": safe.get("max"),
                "warning_min": warning.get("min"),
                "warning_max": warning.get("max"),
                "reference_text": reference_text,
                "design_note": design_note,
                "reason_warning": parameter.get("reason_warning") if not is_pending else None,
                "reason_danger": parameter.get("reason_danger") if not is_pending else None,
                "suggested_action": parameter.get("suggested_action") if not is_pending else None,
                "sources": _source_records(reference_text, profile.get("sources", {})) if not is_pending else [],
                "profile_status": profile["status"],
                "reference_values_pending": is_pending,
            })
    return rows


def seed_reference_ranges(db: Session) -> None:
    rows = _profile_rows()
    existing = {
        (reference.species, reference.parameter_name): reference
        for reference in db.query(FishReferenceRange).all()
    }

    for values in rows:
        reference = existing.get((values["species"], values["parameter_name"]))
        if reference is None:
            db.add(FishReferenceRange(**values))
            continue
        for key, value in values.items():
            setattr(reference, key, value)

    db.commit()
