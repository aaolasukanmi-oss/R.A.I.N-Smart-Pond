from typing import Optional, TypedDict


class GrowthStageProfile(TypedDict):
    label: str
    size: str
    safe_factor: float
    warning_factor: float


GROWTH_STAGE_PROFILES: dict[str, GrowthStageProfile] = {
    "hatchlings_swim_up_fry": {
        "label": "Hatchlings / Swim-up Fry",
        "size": "0.5–1.5 cm",
        "safe_factor": 0.60,
        "warning_factor": 0.72,
    },
    "fry": {
        "label": "Fry",
        "size": "1.5–3 cm",
        "safe_factor": 0.65,
        "warning_factor": 0.78,
    },
    "fingerlings": {
        "label": "Fingerlings",
        "size": "3–5 cm",
        "safe_factor": 0.72,
        "warning_factor": 0.84,
    },
    "post_fingerlings": {
        "label": "Post-Fingerlings",
        "size": "5–8 cm",
        "safe_factor": 0.80,
        "warning_factor": 0.88,
    },
    "juveniles": {
        "label": "Juveniles",
        "size": "8–12 cm",
        "safe_factor": 0.88,
        "warning_factor": 0.93,
    },
    "post_juveniles_melange": {
        "label": "Post-Juveniles / Melange",
        "size": "12–18 cm",
        "safe_factor": 0.94,
        "warning_factor": 0.97,
    },
    "table_size": {
        "label": "Table Size",
        "size": "500 g – 1.2 kg",
        "safe_factor": 1.0,
        "warning_factor": 1.0,
    },
    "jumbo_size": {
        "label": "Jumbo Size",
        "size": "1.5 kg – 3+ kg",
        "safe_factor": 1.0,
        "warning_factor": 1.0,
    },
    "broodstock": {
        "label": "Broodstock",
        "size": "2 kg – 5+ kg — breeding stock",
        "safe_factor": 0.95,
        "warning_factor": 0.98,
    },
}


def adjust_growth_stage_thresholds(
    safe_min: Optional[float],
    safe_max: Optional[float],
    warn_min: Optional[float],
    warn_max: Optional[float],
    growth_stage: str,
) -> tuple[Optional[float], Optional[float], Optional[float], Optional[float]]:
    profile = GROWTH_STAGE_PROFILES[growth_stage]
    safe_factor = profile["safe_factor"]
    warning_factor = profile["warning_factor"]

    if safe_min is not None and safe_max is not None:
        center = (safe_min + safe_max) / 2
        safe_min = center + (safe_min - center) * safe_factor
        safe_max = center + (safe_max - center) * safe_factor
        if warn_min is not None:
            warn_min = min(
                safe_min,
                center + (warn_min - center) * warning_factor,
            )
        if warn_max is not None:
            warn_max = max(
                safe_max,
                center + (warn_max - center) * warning_factor,
            )
    elif safe_max is not None and warn_max is not None:
        original_safe_max = safe_max
        safe_max = safe_max * safe_factor
        warn_max = safe_max + (warn_max - original_safe_max) * warning_factor
    elif safe_min is not None and warn_min is not None:
        warn_min = safe_min - (safe_min - warn_min) * warning_factor

    return safe_min, safe_max, warn_min, warn_max
