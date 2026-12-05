from math import isfinite


def _format_value(value, unit: str) -> str | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    numeric_value = float(value)
    if not isfinite(numeric_value):
        return None
    return f"{numeric_value:g} {unit}".strip()


def _fallback_suggestion(parameter_name: str, incomplete: bool) -> str:
    lowered_name = parameter_name.lower()
    if incomplete:
        if "ammonia" in lowered_name:
            return "Re-test total ammonia and record current pH and temperature readings."
        return f"Take a fresh reading for {parameter_name}."
    if "ammonia" in lowered_name:
        return "Re-test ammonia; if confirmed high, review feeding and consider a partial water change."
    if "dissolved oxygen" in lowered_name:
        return "Check aeration and water movement; aerate if the low reading is confirmed."
    return f"Re-test {parameter_name} and check the sensor before changing pond conditions."


def build_pond_explanation(
    pond_name: str,
    rule_status: str,
    parameters: list[dict],
    has_species_limits: bool,
) -> dict:
    if not has_species_limits:
        return {
            "summary": (
                f"The rule-based pond status is data unavailable. No species "
                f"limits are available for {pond_name}, so current readings "
                "cannot be compared with species-specific ranges."
            ),
            "issues": [],
            "suggestions": ["Select a species with configured water-quality limits."],
        }

    fine_readings = []
    issues = []
    suggestions = []
    for parameter in parameters:
        name = parameter["parameter_name"]
        unit = parameter["unit"] or ""
        status = parameter["status"]
        formatted_value = _format_value(parameter["value"], unit)

        if status == "Safe":
            if formatted_value is not None:
                fine_readings.append(f"{name}: {formatted_value}")
            continue
        if status == "Warning":
            measured = formatted_value or "The latest value"
            range_used = parameter.get("range_used")
            range_text = f" ({range_used})" if range_used else ""
            meaning = parameter.get("reason_warning")
            issue = (
                f"{measured} for {name} is in the species warning range"
                f"{range_text}."
            )
            if meaning:
                issue = f"{issue} Possible meaning: {meaning}"
            issues.append(issue)
        elif status == "Danger":
            measured = formatted_value or "The latest value"
            range_used = parameter.get("range_used")
            range_text = f" ({range_used})" if range_used else ""
            meaning = parameter.get("reason_danger")
            issue = (
                f"{measured} for {name} is outside the species warning limits"
                f"{range_text}."
            )
            if meaning:
                issue = f"{issue} Possible meaning: {meaning}"
            issues.append(issue)
        elif status == "Incomplete":
            issues.append(f"No current {name} reading is available.")
        else:
            continue

        suggestion = parameter.get("suggested_action") or _fallback_suggestion(
            name,
            incomplete=status == "Incomplete",
        )
        if suggestion not in suggestions:
            suggestions.append(suggestion)

    status_text = rule_status.replace("DATA UNAVAILABLE", "data unavailable")
    if rule_status == "SAFE":
        status_text = "safe"
    elif rule_status == "ALERT":
        status_text = "alert"
    elif rule_status == "ENDANGERED":
        status_text = "endangered"

    summary = f"The rule-based pond status is {status_text}."
    if fine_readings:
        summary += " Within safe range: " + "; ".join(fine_readings) + "."
    elif not issues:
        summary += " No current readings can be compared with the species limits."
    if not suggestions:
        suggestions.append("Continue regular monitoring and retest as scheduled.")

    return {
        "summary": summary,
        "issues": issues,
        "suggestions": suggestions,
    }
