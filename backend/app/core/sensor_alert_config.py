from datetime import timedelta


PHYSICAL_RANGES = {
    "Temperature": (-5.0, 60.0),
    "pH": (0.0, 14.0),
    "Conductivity": (0.0, 20000.0),
    "Turbidity": (0.0, 5.1),
    "TDS (ppm)": (0.0, 2000.0),
}

SENSOR_UNITS = {
    "Temperature": "°C",
    "pH": "pH",
    "Conductivity": "µS/cm",
    "Turbidity": "sensor index",
    "TDS (ppm)": "ppm",
}

SUDDEN_JUMP_LIMITS = {
    "Temperature": 5.0,
    "pH": 2.0,
    "Conductivity": 1000.0,
    "Turbidity": 1.0,
    "TDS (ppm)": 500.0,
}

STUCK_CONSECUTIVE_READINGS = 30
MISSING_DATA_AFTER = timedelta(minutes=5)
MISSING_DATA_SCAN_INTERVAL_SECONDS = 30

ALERT_SEVERITY = {
    "STUCK_SENSOR": "ALERT",
    "SUDDEN_JUMP": "ALERT",
    "MISSING_DATA": "ENDANGERED",
    "OUT_OF_RANGE": "ENDANGERED",
}
