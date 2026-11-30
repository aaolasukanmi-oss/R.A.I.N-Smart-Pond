from sqlalchemy.orm import Session
from sqlalchemy import desc
from datetime import timezone
from app.models.pond import Pond
from app.models.devices import Device, DeviceReading
from app.models.monitoring import (
    FishReferenceRange,
    SensorReading,
    PondAssessment,
    Notification,
    HistoricalRecord
)

SOLUTIONS_MAP = {
    "Temperature": {
        "high_problem": "Water temperature exceeds the recommended threshold.",
        "high_effect": "Increases metabolic stress and lowers dissolved oxygen capacity.",
        "high_solution": "Increase pond shading, improve water circulation/aeration, and gradually top up with cooler water (avoid sudden temperature shock).",
        "low_problem": "Water temperature is below the recommended threshold.",
        "low_effect": "Reduces fish feeding activity, growth rate, and immune response.",
        "low_solution": "Reduce feeding volume temporarily and minimize cold water inflow during cool hours."
    },
    "pH": {
        "high_problem": "Water pH is overly alkaline (above safe range).",
        "high_effect": "Increases the toxic fraction of unionized ammonia and causes gill irritation.",
        "high_solution": "Perform a gradual partial water exchange with neutral water and check for excessive algal blooms.",
        "low_problem": "Water pH is overly acidic (below safe range).",
        "low_effect": "Causes gill damage, mucus buildup, and severe physiological stress.",
        "low_solution": "Apply agricultural limestone (calcium carbonate) gradually in small doses and monitor pH over 24 hours."
    },
    "Ammonia, total": {
        "high_problem": "Total ammonia concentration is elevated above safe limits.",
        "high_effect": "Causes gill damage, internal organ stress, and potential mortality if unaddressed.",
        "high_solution": "Reduce or pause feeding temporarily, perform a gradual 20–30% water exchange, remove bottom sludge/uneaten feed, and verify biofiltration.",
    },
    "Dissolved oxygen": {
        "low_problem": "Dissolved oxygen concentration is critically or moderately low.",
        "low_effect": "Causes hypoxia, surface gasping, reduced feeding, and rapid fish mortality.",
        "low_solution": "Activate or increase mechanical aeration immediately, agitate surface water, and check for organic waste overload.",
    }
}

def evaluate_pond_health(pond: Pond, db: Session):
    refs = db.query(FishReferenceRange).filter(FishReferenceRange.species == pond.fish_species).all()
    ref_map = {r.parameter_name: r for r in refs}

    # Get latest reading for each parameter on this pond
    latest_readings = {}
    for param_name in ref_map.keys():
        latest = (
            db.query(SensorReading)
            .filter(SensorReading.pond_id == pond.id, SensorReading.parameter_name == param_name)
            .order_by(desc(SensorReading.timestamp))
            .first()
        )
        latest_device = (
            db.query(DeviceReading)
            .join(Device, Device.device_id == DeviceReading.device_id)
            .filter(
                Device.pond_id == pond.id,
                Device.status == "paired",
                DeviceReading.parameter_name == param_name,
            )
            .order_by(desc(DeviceReading.timestamp))
            .first()
        )
        if latest is None:
            latest = latest_device
        elif latest_device is not None:
            latest_time = latest.timestamp.replace(tzinfo=timezone.utc) if latest.timestamp.tzinfo is None else latest.timestamp
            device_time = latest_device.timestamp.replace(tzinfo=timezone.utc) if latest_device.timestamp.tzinfo is None else latest_device.timestamp
            if device_time > latest_time:
                latest = latest_device
        if latest:
            latest_readings[param_name] = latest

    # If no threshold-capable readings exist yet, status is DATA UNAVAILABLE
    evaluated_params = [
        parameter for parameter in latest_readings
        if ref_map[parameter].has_thresholds
    ]
    if not evaluated_params:
        if pond.health_status != "DATA UNAVAILABLE":
            db.add(PondAssessment(
                pond_id=pond.id,
                status="DATA UNAVAILABLE",
                problem_description="No paired sensor readings are available for this pond."
            ))
        pond.health_status = "DATA UNAVAILABLE"
        db.commit()
        return

    worst_status = "SAFE"
    findings = []

    for param_name in evaluated_params:
        reading = latest_readings[param_name]
        ref = ref_map[param_name]
        val = reading.value

        param_status = "SAFE"
        direction = None

        # Check critical thresholds first (ENDANGERED)
        if ref.critical_high is not None and val >= ref.critical_high:
            param_status = "ENDANGERED"
            direction = "high"
        elif ref.critical_low is not None and val <= ref.critical_low:
            param_status = "ENDANGERED"
            direction = "low"
        # Check warning/optimal thresholds (ALERT)
        elif (ref.warning_high is not None and val >= ref.warning_high) or (ref.optimal_max is not None and val > ref.optimal_max):
            param_status = "ALERT"
            direction = "high"
        elif (ref.warning_low is not None and val <= ref.warning_low) or (ref.optimal_min is not None and val < ref.optimal_min):
            param_status = "ALERT"
            direction = "low"

        if param_status != "SAFE":
            sol_info = SOLUTIONS_MAP.get(param_name, {})
            findings.append({
                "status": param_status,
                "parameter": param_name,
                "value": val,
                "unit": ref.unit,
                "optimal_range": f"{ref.optimal_min} - {ref.optimal_max} {ref.unit}",
                "problem": sol_info.get(f"{direction}_problem", f"{param_name} is out of optimal range."),
                "effect": sol_info.get(f"{direction}_effect", "Potential physiological stress to fish."),
                "solution": sol_info.get(f"{direction}_solution", "Inspect pond conditions and adjust gradually.")
            })

            if param_status == "ENDANGERED":
                worst_status = "ENDANGERED"
            elif param_status == "ALERT" and worst_status != "ENDANGERED":
                worst_status = "ALERT"

    previous_status = pond.health_status
    pond.health_status = worst_status

    if worst_status == "SAFE":
        assessment = PondAssessment(
            pond_id=pond.id,
            status="SAFE",
            problem_description=f"All monitored parameters for {pond.fish_species} are within optimal ranges."
        )
        db.add(assessment)
    else:
        # Prioritize ENDANGERED findings first
        findings.sort(key=lambda x: 0 if x["status"] == "ENDANGERED" else 1)
        primary = findings[0]

        assessment = PondAssessment(
            pond_id=pond.id,
            status=worst_status,
            affected_parameter=primary["parameter"],
            measured_value=primary["value"],
            problem_description=primary["problem"],
            possible_effect=primary["effect"],
            suggested_solution=primary["solution"]
        )
        db.add(assessment)

        # Trigger notifications & historical log if status worsened from SAFE or changed
        if previous_status != worst_status:
            recipients = set()
            # Farm Admin
            if pond.farm_id:
                from app.models.pond import Farm
                farm = db.query(Farm).filter(Farm.id == pond.farm_id).first()
                if farm:
                    recipients.add(farm.admin_id)
            if pond.manager_id:
                recipients.add(pond.manager_id)
            if pond.farmer_id:
                recipients.add(pond.farmer_id)

            for uid in recipients:
                notif = Notification(
                    user_id=uid,
                    pond_id=pond.id,
                    severity=worst_status,
                    affected_parameter=primary["parameter"],
                    actual_reading=f"{primary['value']} {primary['unit']}",
                    recommended_range=primary["optimal_range"],
                    possible_problem=primary["problem"],
                    proposed_solution=primary["solution"]
                )
                db.add(notif)

            hist = HistoricalRecord(
                pond_id=pond.id,
                previous_status=previous_status,
                new_status=worst_status,
                abnormal_parameters=", ".join([f"{f['parameter']} ({f['value']} {f['unit']})" for f in findings]),
                proposed_solutions=primary["solution"]
            )
            db.add(hist)

    db.commit()